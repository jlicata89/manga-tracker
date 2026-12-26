import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, transaction } from "../db/index.ts";
import { importMatch, recordAutomaticImport } from "../matching/service.ts";
import { observeFiles } from "./discovery.ts";
import {
  cleanupStage,
  FileSafetyError,
  inspectSource,
  publicationState,
  publishStage,
  quarantineSource,
  rewriteStage,
  stageSource,
  verifyStage,
} from "./files.ts";
import {
  advance,
  audit,
  ImportError,
  lockJob,
  type Job,
  type State,
} from "./journal.ts";
import {
  automaticEnabled,
  currentSource,
  destination,
  plan,
  problem,
  recheck,
  sourceOf,
  writesEnabled,
} from "./planning.ts";

interface Hooks {
  // Only local callers can inject fault checkpoints. No paths or callbacks come from the queue.
  onChunk?: () => Promise<void>;
  onRewrite?: () => Promise<void>;
  beforeCommit?: () => Promise<void>;
  beforePublish?: () => Promise<void>;
  afterPublish?: () => Promise<void>;
}
const intake: State[] = ["VALIDATING", "EXTRACTING", "MATCHING"];
const writing: State[] = [
  "AUTO_APPROVED",
  "STAGING",
  "WRITING_METADATA",
  "VERIFYING",
  "COMMITTING",
];
const transient = new Set([
  "database_busy",
  "EACCES",
  "EPERM",
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "EIO",
  "EAGAIN",
  "ESTALE",
  "ENOTCONN",
  "ETIMEDOUT",
  "ENOENT",
  "EBUSY",
  "EMFILE",
]);
const maxAttempts = 3;

async function ingestStep(c: PoolClient, j: Job) {
  if (j.state === "VALIDATING") {
    const f = (
      await c.query(
        `SELECT f.archive_status,f.problems FROM library_files f JOIN library_roots r ON r.id=f.root_id
    WHERE f.id=$1 AND f.sha256=$2 AND f.relative_path=$3 AND r.path=$4 AND r.enabled AND r.kind='inbox'
    AND f.reconciled AND f.unseen_since IS NULL AND f.missing_since IS NULL FOR SHARE OF f,r`,
        [j.file_id, j.source_sha256, j.relative_path, j.source_root],
      )
    ).rows[0];
    if (!f) throw new ImportError(409, "stale_source");
    if (f.archive_status !== "valid") {
      j.manifest_json = {
        reason: f.archive_status,
        problems: f.problems,
        quarantine: "retained_in_inbox",
      };
      if (writesEnabled() && process.env.IMPORT_QUARANTINE_ROOT) {
        const { root, identity } = await destination(c, true);
        await quarantineSource(sourceOf(j), root, identity, j.id);
        j.manifest_json.quarantine = ".manga-quarantine-" + j.id + ".bin";
      }
      await advance(
        c,
        j,
        "QUARANTINED",
        "quarantined",
        "worker",
        "invalid_archive",
      );
      return;
    }
    await advance(c, j, "EXTRACTING", "validated");
  } else if (j.state === "EXTRACTING") {
    await currentSource(c, j);
    const doc = await inspectSource(sourceOf(j));
    j.manifest_json = { embeddedFields: Object.keys(doc.fields) };
    await advance(c, j, "MATCHING", "extracted");
  } else {
    const match = await importMatch(c, j.file_id, true);
    await currentSource(c, j);
    j.manifest_json = {
      matchRevision: match.revision,
      sourceSha256: j.source_sha256,
    };
    // A manual selection never turns into permission to write on its own.
    if (
      automaticEnabled() &&
      !match.manual &&
      match.chosen &&
      (match.chosen.calibratedConfidence ?? 0) >= 0.95
    ) {
      // Retain the reviewer's candidates even if validation or the unique
      // destination reservation blocks an unattended import.
      await c.query("SAVEPOINT automatic_plan");
      try {
        const p = await plan(c, j, "review", true);
        j.manifest_json = p.manifest;
        j.release_id = p.manifest.releaseId;
        j.target_root = p.root;
        j.root_identity = p.identity;
        j.destination_name = p.manifest.destination;
        j.attempts++;
        await advance(c, j, "AUTO_APPROVED", "calibrated_approval");
      } catch (err) {
        await c.query("ROLLBACK TO SAVEPOINT automatic_plan");
        const retained = await lockJob(c, j.id);
        retained.manifest_json = {
          matchRevision: match.revision,
          sourceSha256: retained.source_sha256,
        };
        await advance(
          c,
          retained,
          "NEEDS_REVIEW",
          "automatic_plan_blocked",
          "worker",
          problem(err),
        );
      }
    } else await advance(c, j, "NEEDS_REVIEW", "matched");
  }
}

async function allowedTarget(c: PoolClient, j: Job) {
  const { root, identity } = await destination(c);
  if (j.target_root !== root || j.root_identity !== identity)
    throw new ImportError(409, "output_changed");
  return { root, identity };
}

// The stage is private. Keep the job and mount registration locks, but release
// scanner, match and catalog locks before doing a long copy or rewrite. The
// actual publication checks all evidence again under lock after hashing.
async function stagingPlan(c: PoolClient, j: Job) {
  await c.query("SAVEPOINT private_plan");
  const p = await recheck(c, j);
  await c.query("ROLLBACK TO SAVEPOINT private_plan");
  return p;
}

async function writeStep(c: PoolClient, j: Job, hooks: Hooks) {
  // A completed publication is recognizable even when the inbox subsequently goes
  // offline. Bind that read to the recorded output mount. Any new write still
  // requires the full overlap and source checks in recheck().
  if (
    !j.target_root ||
    !j.root_identity ||
    process.env.IMPORT_OUTPUT_ROOT !== j.target_root
  )
    throw new ImportError(409, "output_changed");
  const { root, identity } =
    j.state === "COMMITTING"
      ? { root: j.target_root, identity: j.root_identity }
      : await allowedTarget(c, j);
  const name = j.destination_name!;
  const stage = j.stage_id!;
  if (j.state === "AUTO_APPROVED") {
    j.stage_id = randomUUID();
    await advance(c, j, "STAGING", "stage_reserved");
  } else if (j.state === "STAGING") {
    const p = j.manifest_json.skip
      ? await recheck(c, j)
      : await stagingPlan(c, j);
    if (p.manifest.skip) {
      j.output_sha256 = p.manifest.existingSha256;
      j.manifest_json.outputSha256 = j.output_sha256;
      j.stage_id = null;
      await advance(c, j, "IMPORTED", "skipped_identical");
      return;
    }
    await stageSource(sourceOf(j), root, identity, stage, hooks.onChunk);
    await advance(c, j, "WRITING_METADATA", "source_copied");
  } else if (j.state === "WRITING_METADATA") {
    const { document } = await stagingPlan(c, j);
    j.output_sha256 = await rewriteStage(
      root,
      identity,
      stage,
      j.source_sha256!,
      document,
      hooks.onRewrite,
    );
    await advance(c, j, "VERIFYING", "metadata_written");
  } else if (j.state === "VERIFYING") {
    await verifyStage(root, identity, stage, j.output_sha256!);
    await recheck(c, j);
    j.manifest_json.outputSha256 = j.output_sha256;
    // This transaction must commit before publishing. The next worker can
    // identify the one allowed output even after a lost acknowledgement.
    await advance(c, j, "COMMITTING", "verified");
  } else if (j.state === "COMMITTING") {
    await hooks.beforeCommit?.();
    const receipt = () =>
      publicationState(root, identity, stage, j.output_sha256!, name);
    const review = async (code: string) => {
      delete j.manifest_json.signature;
      await advance(
        c,
        j,
        "NEEDS_REVIEW",
        "publication_blocked",
        "worker",
        code,
      );
    };
    const state = await receipt();
    if (state === "foreign") return review("destination_exists");
    if (state === "missing") {
      let linkAttempted = false;
      try {
        const source = await inspectSource(sourceOf(j));
        await publishStage(root, identity, stage, j.output_sha256!, name, {
          async beforeLink() {
            await recheck(c, j, source);
            await hooks.beforePublish?.();
          },
          linkAttempted() {
            linkAttempted = true;
          },
        });
      } catch (err) {
        const code = problem(err);
        // With a missing receipt, even a raw errno (e.g. a removed source)
        // before the syscall proves that this attempt cannot have published.
        if (!linkAttempted) return review(code);
        if (code !== "EEXIST") throw err;
        if ((await receipt()) !== "published")
          return review("destination_exists");
      }
      await hooks.afterPublish?.();
    }
    if (j.manifest_json.automatic && j.manifest_json.automaticDecision)
      await recordAutomaticImport(
        c,
        j.file_id,
        j.release_id!,
        j.source_sha256!,
        j.manifest_json.matchRevision,
        j.manifest_json.automaticDecision,
      );
    await advance(
      c,
      j,
      "IMPORTED",
      state === "missing" ? "published" : "recovered_publication",
    );
  }
}

async function cleanup(c: PoolClient, j: Job) {
  if (!j.stage_id || !writesEnabled() || j.retry_state === "COMMITTING") return;
  // A successful commit may be recovered with the inbox offline. Only the
  // configured output mount and this job's private marker authorize cleanup.
  if (
    !j.target_root ||
    !j.root_identity ||
    process.env.IMPORT_OUTPUT_ROOT !== j.target_root
  )
    throw new ImportError(409, "output_changed");
  await cleanupStage(j.target_root, j.root_identity, j.stage_id);
  await audit(c, j, "stage_cleaned");
  await c.query("UPDATE import_jobs SET stage_id=NULL WHERE id=$1", [j.id]);
}

async function failed(id: string, revision: number, error: unknown) {
  const code = problem(error);
  await transaction(async (c) => {
    const j = await lockJob(c, id);
    if (j.revision !== revision) return;
    if (j.state === "FAILED_RETRYABLE") {
      // A failed cleanup rolls back the tentative increment in processImport.
      // Record this attempt without losing the original resume checkpoint.
      j.attempts++;
      await advance(c, j, "FAILED_RETRYABLE", "resume_failed", "worker", code);
    } else if (j.state === "COMMITTING") {
      // Even a network error can mean the link succeeded. Keep its reservation
      // and reconcile exactly this destination, never start another import.
      j.retry_state = "COMMITTING";
      await advance(
        c,
        j,
        "FAILED_RETRYABLE",
        "publication_uncertain",
        "worker",
        code,
      );
    } else if (
      [
        "stale_preview",
        "stale_evidence",
        "stale_source",
        "manual_review_required",
        "destination_exists",
        "selection_required",
        "reservation_conflict",
      ].includes(code) ||
      (j.state === "MATCHING" && !transient.has(code))
    ) {
      delete j.manifest_json.signature;
      await advance(c, j, "NEEDS_REVIEW", "review_required", "worker", code);
    } else if (
      transient.has(code) ||
      code === "EEXIST" ||
      error instanceof FileSafetyError ||
      code === "output_changed"
    ) {
      j.retry_state = j.state;
      await advance(c, j, "FAILED_RETRYABLE", "interrupted", "worker", code);
    } else {
      await advance(c, j, "FAILED_PERMANENT", "failed", "worker", code);
    }
  });
}

// Each checkpoint holds one row lock. Cancellation can win between operations.
// A worker that loses its DB connection cannot advance a rolled-back revision.
export async function processImport(id: string, hooks: Hooks = {}) {
  for (let step = 0; step < 12; step++) {
    let revision: number | undefined;
    try {
      const again = await transaction(async (c) => {
        const j = await lockJob(c, id);
        if (intake.includes(j.state)) {
          revision = j.revision;
          await ingestStep(c, j);
          return true;
        }
        if (!writesEnabled()) return false;
        if (
          j.state === "FAILED_RETRYABLE" &&
          j.retry_state &&
          j.attempts < maxAttempts
        ) {
          revision = j.revision;
          const next = j.retry_state;
          j.attempts++;
          j.retry_state = null;
          if (next === "COMMITTING" || intake.includes(next)) {
            await advance(c, j, next, "resume");
          } else {
            // A killed copy or rewrite is never used as a ready file. Clean only
            // the marked attempt, then reserve a fresh private staging directory.
            if (j.stage_id) await cleanup(c, j);
            j.stage_id = randomUUID();
            j.output_sha256 = null;
            await advance(c, j, "STAGING", "restage");
          }
          return true;
        }
        if (writing.includes(j.state)) {
          revision = j.revision;
          await writeStep(c, j, hooks);
          return true;
        }
        if (
          j.stage_id &&
          j.retry_state !== "COMMITTING" &&
          j.state !== "FAILED_RETRYABLE"
        ) {
          try {
            await cleanup(c, j);
          } catch (err) {
            await audit(c, j, "cleanup_deferred", "worker", {
              code: problem(err),
            });
            // Keep the stage reference for the operator but don't spin on a
            // foreign or unrecognizable staging directory.
            await c.query(
              "UPDATE import_jobs SET manifest_json=manifest_json || jsonb_build_object('cleanupWarning',$2::text) WHERE id=$1",
              [j.id, problem(err)],
            );
          }
        }
        return false;
      });
      if (!again) return;
    } catch (err) {
      if (revision === undefined) throw err;
      await failed(id, revision, err);
      return;
    }
  }
}

export async function observeInbox(rootId: string, scanId?: string) {
  await observeFiles(rootId, scanId, processImport);
  // Recover a previous crash in the read-only part even when writes are disabled.
  await recoverImports();
}

export async function recoverImports() {
  const rows = (
    await pool.query<{ id: string }>(
      `SELECT id FROM import_jobs WHERE state=ANY($1::text[]) OR
 ($2 AND ((state='FAILED_RETRYABLE' AND retry_state IS NOT NULL AND attempts<$3 AND updated_at<now()-interval '10 seconds')
 OR (stage_id IS NOT NULL AND state IN ('IMPORTED','CANCELLED','NEEDS_REVIEW','FAILED_PERMANENT')
 AND NOT manifest_json ? 'cleanupWarning')))
 ORDER BY updated_at,id LIMIT 50`,
      [
        writesEnabled() ? [...intake, ...writing] : intake,
        writesEnabled(),
        maxAttempts,
      ],
    )
  ).rows;
  for (const row of rows) {
    try {
      await processImport(row.id);
    } catch (err) {
      // A contended job remains durable. Keep processing unrelated jobs.
      if (problem(err) !== "database_busy") throw err;
    }
  }
}
