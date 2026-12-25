import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { transaction } from "../db/index.ts";
import { MatchingError } from "../matching/service.ts";
import {
  advance,
  forgetPlan,
  ImportError,
  lockJob,
  view,
  type Job,
  type Collision,
} from "./journal.ts";
import { writesEnabled, plan, problem, recheck } from "./planning.ts";
export {
  listImports,
  getImport,
  IMPORT_STATES,
  ImportError,
  type ImportView,
} from "./journal.ts";
export { observeInbox, recoverImports } from "./execution.ts";

type Action = "approve" | "reject" | "ignore" | "retry" | "cancel";
type Request = { id: string; revision: number };
type Input = { revision: number; idempotencyKey: string; confirm?: boolean };

function refusal(error: unknown): never {
  if (error instanceof ImportError) throw error;
  if (error instanceof MatchingError)
    throw new ImportError(error.statusCode, error.code);
  if ((error as { code?: string }).code === "23505")
    throw new ImportError(409, "reservation_conflict");
  throw new ImportError(409, problem(error));
}

export async function previewImport(
  id: string,
  input: { revision: number; collision: Collision },
) {
  return transaction(async (c) => {
    const j = await lockJob(c, id, input.revision);
    if (j.state !== "NEEDS_REVIEW") throw new ImportError(409, "not_in_review");
    if (j.stage_id) throw new ImportError(409, "stage_cleanup_pending");
    const p = await plan(c, j, input.collision);
    j.manifest_json = p.manifest;
    j.release_id = p.manifest.releaseId;
    j.target_root = p.root;
    j.root_identity = p.identity;
    j.destination_name = p.manifest.destination;
    return advance(
      c,
      j,
      "NEEDS_REVIEW",
      "preview",
      "admin",
      p.manifest.blocked,
    );
  }).catch(refusal);
}

async function apply(c: PoolClient, j: Job, action: Action) {
  if (action === "approve") {
    if (
      j.state !== "NEEDS_REVIEW" ||
      !j.manifest_json.signature ||
      j.manifest_json.automatic
    )
      throw new ImportError(409, "preview_required");
    if (!writesEnabled()) throw new ImportError(409, "dry_run");
    if (j.manifest_json.blocked)
      throw new ImportError(409, "collision_unresolved");
    await recheck(c, j);
    j.stage_id = randomUUID();
    j.attempts++;
    return advance(c, j, "STAGING", "approve", "admin");
  }
  if (
    j.state === "IMPORTED" ||
    j.state === "CANCELLED" ||
    j.state === "COMMITTING"
  )
    throw new ImportError(409, "already_final");
  // After an uncertain publication the only valid operation is reconciliation
  // of that same intent. A new preview could otherwise publish a second copy.
  if (j.retry_state === "COMMITTING") {
    if (action !== "retry") throw new ImportError(409, "commit_pending");
    if (!writesEnabled()) throw new ImportError(409, "dry_run");
    j.retry_state = null;
    j.attempts++;
    return advance(c, j, "COMMITTING", "resume_commit", "admin");
  }
  if (action === "retry") {
    if (
      ![
        "QUARANTINED",
        "FAILED_RETRYABLE",
        "FAILED_PERMANENT",
        "NEEDS_REVIEW",
      ].includes(j.state)
    )
      throw new ImportError(409, "not_retryable");
    if (
      (
        await c.query(
          "SELECT 1 FROM import_jobs WHERE file_id=$1 AND id<>$2 AND created_at >= $3",
          [j.file_id, j.id, j.created_at],
        )
      ).rowCount
    )
      throw new ImportError(409, "superseded_job");
    if (j.stage_id) {
      // Only the worker may clean private output. A manual retry must not
      // forget a partial stage, nor reuse a plan without checking it again.
      if (j.state !== "FAILED_RETRYABLE" || !j.retry_state)
        throw new ImportError(409, "stage_cleanup_pending");
      if (!writesEnabled()) throw new ImportError(409, "dry_run");
      j.attempts = 0;
      return advance(c, j, "FAILED_RETRYABLE", "retry_requested", "admin");
    }
    forgetPlan(j);
    j.attempts = 0;
    j.stable_since = new Date();
    j.observations = 0;
    j.manifest_json = { waitStarted: Date.now() };
    return advance(c, j, "STABILIZING", "retry", "admin");
  }
  if (action !== "cancel" && j.state !== "NEEDS_REVIEW")
    throw new ImportError(409, "not_in_review");
  j.retry_state = null;
  return advance(c, j, "CANCELLED", action, "admin");
}

// A batch claims a single key and locks jobs in consistent order. A failure
// rolls the whole approval back. The worker publishes each approved file separately.
async function decide(
  items: Request[],
  action: Action,
  key: string,
  batch: boolean,
) {
  if (!/^[^\s,]{8,200}$/.test(key))
    throw new ImportError(400, "idempotency_key_required");
  return transaction(async (c) => {
    const request = { action, items, batch };
    const claimed = await c.query(
      "INSERT INTO import_action_keys VALUES($1,$2,now()) ON CONFLICT DO NOTHING",
      [key, request],
    );
    if (!claimed.rowCount) {
      const prior = (
        await c.query(
          "SELECT request_json FROM import_action_keys WHERE idempotency_key=$1",
          [key],
        )
      ).rows[0];
      if (!isDeepStrictEqual(prior.request_json, request))
        throw new ImportError(409, "idempotency_key_reused");
    }
    const result = new Map<string, ReturnType<typeof view>>();
    for (const item of [...items].sort((a, b) => a.id.localeCompare(b.id))) {
      const job = await lockJob(
        c,
        item.id,
        claimed.rowCount ? item.revision : undefined,
      );
      result.set(
        item.id,
        claimed.rowCount ? await apply(c, job, action) : view(job),
      );
    }
    return items.map((x) => result.get(x.id)!);
  }).catch(refusal);
}

export async function actOnImport(id: string, action: Action, input: Input) {
  if (action === "approve" && input.confirm !== true)
    throw new ImportError(400, "confirmation_required");
  return (
    await decide(
      [{ id, revision: input.revision }],
      action,
      input.idempotencyKey,
      false,
    )
  )[0];
}
export async function approveBatch(
  items: Request[],
  count: number,
  idempotencyKey: string,
) {
  if (
    count !== items.length ||
    count < 1 ||
    count > 20 ||
    new Set(items.map((x) => x.id.toLowerCase())).size !== count
  )
    throw new ImportError(400, "invalid_batch");
  return decide(items, "approve", idempotencyKey, true);
}
