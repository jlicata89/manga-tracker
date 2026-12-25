import type { PoolClient } from "pg";
import { pool } from "../db/index.ts";

export const IMPORT_STATES = [
  "DISCOVERED",
  "STABILIZING",
  "VALIDATING",
  "EXTRACTING",
  "MATCHING",
  "AUTO_APPROVED",
  "NEEDS_REVIEW",
  "QUARANTINED",
  "STAGING",
  "WRITING_METADATA",
  "VERIFYING",
  "COMMITTING",
  "IMPORTED",
  "FAILED_RETRYABLE",
  "FAILED_PERMANENT",
  "CANCELLED",
] as const;
export type State = (typeof IMPORT_STATES)[number];
export class ImportError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export type Collision = "review" | "keep-both" | "skip-identical";
export interface Job {
  id: string;
  file_id: string;
  source_root: string;
  relative_path: string;
  source_sha256: string | null;
  size_bytes: string;
  mtime_ns: string;
  scan_id: string;
  observations: number;
  stable_since: Date;
  state: State;
  revision: number;
  attempts: number;
  release_id: string | null;
  target_root: string | null;
  root_identity: string | null;
  stage_id: string | null;
  destination_name: string | null;
  output_sha256: string | null;
  manifest_json: Record<string, unknown>;
  error_code: string | null;
  retry_state: State | null;
  created_at: Date;
  updated_at: Date;
}
export function view(j: Job) {
  return {
    id: j.id,
    fileId: j.file_id,
    state: j.state,
    revision: j.revision,
    attempts: j.attempts,
    relativePath: j.relative_path,
    releaseId: j.release_id,
    errorCode: j.error_code,
    manifest: j.manifest_json,
    createdAt: j.created_at.toISOString(),
    updatedAt: j.updated_at.toISOString(),
  };
}
export type ImportView = ReturnType<typeof view>;

export async function getImport(id: string) {
  const j = (
    await pool.query<Job>("SELECT * FROM import_jobs WHERE id=$1", [id])
  ).rows[0];
  if (!j) throw new ImportError(404, "import_not_found");
  return view(j);
}
export async function listImports(filter: {
  status?: string;
  limit: number;
  cursor: number;
  open?: boolean;
}) {
  const { rows } = await pool.query<Job>(
    `SELECT * FROM import_jobs
 WHERE ($1::text IS NULL OR state=$1)
 AND (NOT $2::boolean OR state IN ('NEEDS_REVIEW','QUARANTINED','FAILED_RETRYABLE','FAILED_PERMANENT'))
 ORDER BY created_at,id OFFSET $3 LIMIT $4`,
    [
      filter.status ?? null,
      filter.open ?? false,
      filter.cursor,
      filter.limit + 1,
    ],
  );
  return {
    items: rows.slice(0, filter.limit).map(view),
    nextCursor:
      rows.length > filter.limit ? filter.cursor + filter.limit : null,
  };
}

export async function lockJob(c: PoolClient, id: string, revision?: number) {
  const j = (
    await c.query<Job>("SELECT * FROM import_jobs WHERE id=$1 FOR UPDATE", [id])
  ).rows[0];
  if (!j) throw new ImportError(404, "import_not_found");
  if (revision !== undefined && revision !== j.revision)
    throw new ImportError(409, "stale_revision");
  return j;
}

export async function audit(
  c: PoolClient,
  j: Job,
  action: string,
  actor = "worker",
  before: unknown = null,
) {
  await c.query(
    `INSERT INTO audit_events(actor,action,entity_type,entity_id,before_json,after_json)
 VALUES($1,$2,'import_job',$3,$4,$5)`,
    [
      actor,
      "import." + action,
      j.id,
      before,
      {
        state: j.state,
        revision: j.revision,
        fileId: j.file_id,
        source: j.relative_path,
        sha256: j.source_sha256,
        stage: j.stage_id,
        destination: j.destination_name,
        output: j.output_sha256,
        releaseId: j.release_id,
        attempts: j.attempts,
        error: j.error_code,
        manifest: j.manifest_json,
      },
    ],
  );
}

// All persisted transitions and their audit events share a transaction and row lock.
export async function advance(
  c: PoolClient,
  j: Job,
  state: State,
  action: string,
  actor = "worker",
  error: string | null = null,
) {
  const before = { state: j.state, revision: j.revision };
  const { rows } = await c.query<Job>(
    `UPDATE import_jobs SET state=$2, revision=revision+1, updated_at=clock_timestamp(),
   attempts=$3,release_id=$4,target_root=$5,root_identity=$6,stage_id=$7,destination_name=$8,
   output_sha256=$9,manifest_json=$10,error_code=$11,retry_state=$12,observations=$13,
   scan_id=$14,stable_since=$15,source_sha256=$16,relative_path=$17,size_bytes=$18,mtime_ns=$19
   WHERE id=$1 AND revision=$20 RETURNING *`,
    [
      j.id,
      state,
      j.attempts,
      j.release_id,
      j.target_root,
      j.root_identity,
      j.stage_id,
      j.destination_name,
      j.output_sha256,
      j.manifest_json,
      error,
      j.retry_state,
      j.observations,
      j.scan_id,
      j.stable_since,
      j.source_sha256,
      j.relative_path,
      j.size_bytes,
      j.mtime_ns,
      j.revision,
    ],
  );
  if (!rows.length) throw new ImportError(409, "stale_revision");
  Object.assign(j, rows[0]);
  await audit(c, j, action, actor, before);
  return view(j);
}
export function forgetPlan(j: Job) {
  j.target_root =
    j.root_identity =
    j.destination_name =
    j.output_sha256 =
    j.stage_id =
    j.release_id =
    j.retry_state =
      null;
  j.manifest_json = {};
}
