import type { PoolClient } from "pg";
import { pool, transaction } from "../db/index.ts";
import { advance, audit, type Job } from "./journal.ts";

type Observation = Pick<
  Job,
  | "file_id"
  | "source_root"
  | "relative_path"
  | "source_sha256"
  | "size_bytes"
  | "mtime_ns"
  | "scan_id"
> & { archive_status: string };
function interval(key: string, fallback: number, min: number) {
  const n = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(n) || n < min || n > 2147483647)
    throw new Error("Invalid " + key);
  return n;
}

// Use two or more distinct completed scans. Replayed notifications, a held
// disappearance or a partial traversal must not make a file stable.
async function observe(c: PoolClient, f: Observation) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,9009))", [
    f.file_id,
  ]);
  let j = (
    await c.query<Job>(
      "SELECT * FROM import_jobs WHERE file_id=$1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [f.file_id],
    )
  ).rows[0];
  // An older page may have waited for another observer. Never apply that old
  // scan over a newer decision, or count a single traversal twice.
  if (
    !(
      await c.query(
        `SELECT 1 FROM library_files f JOIN library_roots r ON r.id=f.root_id
    WHERE f.id=$1 AND f.last_seen_scan_id=$2 AND f.reconciled AND r.kind='inbox' AND r.enabled
    AND f.relative_path=$3 AND f.sha256 IS NOT DISTINCT FROM $4
    AND f.unseen_since IS NULL AND f.missing_since IS NULL FOR SHARE OF f,r`,
        [f.file_id, f.scan_id, f.relative_path, f.source_sha256],
      )
    ).rowCount
  )
    return;
  const changed =
    j &&
    (f.source_sha256 !== j.source_sha256 ||
      f.relative_path !== j.relative_path ||
      f.size_bytes !== j.size_bytes ||
      f.mtime_ns !== j.mtime_ns);
  if (j && j.state !== "STABILIZING") {
    // A retained source, even when renamed or touched, is never a second delivery.
    if (j.source_sha256 === f.source_sha256 || !changed) return;
    if (
      j.retry_state === "COMMITTING" ||
      ![
        "NEEDS_REVIEW",
        "QUARANTINED",
        "FAILED_RETRYABLE",
        "FAILED_PERMANENT",
        "IMPORTED",
        "CANCELLED",
      ].includes(j.state)
    )
      return;
    if (["NEEDS_REVIEW", "FAILED_RETRYABLE"].includes(j.state))
      await advance(c, j, "CANCELLED", "source_replaced");
  }
  if (!j || j.state !== "STABILIZING") {
    j = (
      await c.query<Job>(
        `INSERT INTO import_jobs(file_id,source_root,relative_path,source_sha256,size_bytes,mtime_ns,scan_id)
   VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [
          f.file_id,
          f.source_root,
          f.relative_path,
          f.source_sha256,
          f.size_bytes,
          f.mtime_ns,
          f.scan_id,
        ],
      )
    ).rows[0];
    await audit(c, j, "discovered");
    await advance(c, j, "STABILIZING", "waiting");
    return;
  }
  if (j.scan_id === f.scan_id) return;
  Object.assign(j, {
    scan_id: f.scan_id,
    source_sha256: f.source_sha256,
    relative_path: f.relative_path,
    size_bytes: f.size_bytes,
    mtime_ns: f.mtime_ns,
  });
  if (changed || !f.source_sha256) {
    j.stable_since = new Date();
    j.observations = 1;
  } else j.observations++;
  const stable =
    f.source_sha256 &&
    j.observations >= interval("IMPORT_STABLE_SCANS", 2, 2) &&
    Date.now() - j.stable_since.getTime() >=
      interval("IMPORT_STABLE_MS", 30000, 0);
  if (!stable) {
    const started = Number(
      j.manifest_json.waitStarted ?? j.created_at.getTime(),
    );
    if (
      Date.now() - started >=
      interval("IMPORT_MAX_WAIT_MS", 86400000, 1000)
    ) {
      await advance(
        c,
        j,
        "FAILED_PERMANENT",
        "wait_exhausted",
        "worker",
        "stability_timeout",
      );
    } else await advance(c, j, "STABILIZING", "observed");
    return;
  }
  j.manifest_json = { archiveStatus: f.archive_status };
  await advance(c, j, "VALIDATING", "stable");
  return j.id;
}

export async function observeFiles(
  rootId: string,
  scanId: string | undefined,
  run: (id: string) => Promise<void>,
) {
  let cursor: string | null = null;
  // Do not hold a connection while processing the page of files.
  for (;;) {
    const rows: Observation[] = (
      await pool.query<Observation>(
        `SELECT f.id file_id,r.path source_root,f.relative_path,f.sha256 source_sha256,f.size_bytes,f.mtime_ns,
  f.last_seen_scan_id scan_id,f.archive_status FROM library_files f JOIN library_roots r ON r.id=f.root_id
  JOIN scan_jobs s ON s.id=f.last_seen_scan_id
  LEFT JOIN LATERAL (SELECT state,source_sha256 FROM import_jobs WHERE file_id=f.id ORDER BY created_at DESC LIMIT 1) j ON true
  WHERE r.id=$1 AND r.kind='inbox' AND r.enabled AND f.reconciled AND f.unseen_since IS NULL AND f.missing_since IS NULL
   AND s.status='completed' AND s.error IS NULL AND s.mode<>'dry-run'
   AND s.id=coalesce($2::uuid,(SELECT id FROM scan_jobs WHERE root_id=$1 AND mode<>'dry-run' ORDER BY started_at DESC LIMIT 1))
   AND ($3::uuid IS NULL OR f.id>$3)
   AND (j.state IS NULL OR j.state='STABILIZING' OR j.source_sha256 IS DISTINCT FROM f.sha256)
  ORDER BY f.id LIMIT 100`,
        [rootId, scanId ?? null, cursor],
      )
    ).rows;
    for (const f of rows) {
      cursor = f.file_id;
      const id = await transaction((c) => observe(c, f));
      if (id) await run(id);
    }
    if (rows.length < 100) return;
  }
}
