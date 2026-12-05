import { lstat, stat } from "node:fs/promises";
import type pg from "pg";
import { inspectCbz, type CbzInspection } from "../comicinfo/index.ts";
import { pool, transaction } from "../db/index.ts";
import { pathEvidence } from "./evidence.ts";
import { mapLimit, sha256File, statFingerprint } from "./fingerprint.ts";
import {
  RootUnavailableError,
  WalkInterruptedError,
  walkLibrary,
  type WalkEvent,
} from "./walk.ts";

// The incremental, read-only library scanner (MANGA-004, spec section 5). It reads files and writes only database
// rows: it never opens a library file for writing, never renames or deletes one, and never changes ownership. A
// file that disappears is first "unseen", then "missing" after a completed scan, the root's grace period and a root
// availability check. An unreadable root is never taken as an empty one.

/** Bumped when inspection results change meaning, so stored rows are re-inspected. 0 marks rows to retry. */
export const INSPECTOR_VERSION = 1;
const RETRY_INSPECTION = 0;

export type ScanMode = "incremental" | "full" | "dry-run";
export type ScanStatus =
  "running" | "completed" | "root-unavailable" | "failed";

export interface ScanOptions {
  /** incremental (default) skips unchanged files; full re-hashes and re-inspects everything; dry-run writes no file rows. */
  mode?: ScanMode;
  /** Files hashed and inspected at once (default 2). */
  concurrency?: number;
  /** Files per committed batch and checkpoint (default 250). */
  batchSize?: number;
  /** Throttle for hashing reads, in bytes per second (default unthrottled). */
  hashBytesPerSecond?: number;
  /** A scan that would make more than this fraction of known files unseen is held (default 0.5). */
  massMissingFraction?: number;
  /** Mark files unseen even when the mass-disappearance guard would hold them. */
  allowMassMissing?: boolean;
  /** A running scan whose heartbeat is older than this is resumed rather than reported as in progress (default 10 min). */
  staleAfterMs?: number;
  /** Called after each committed batch. Tests use it to simulate a crash between batches. */
  onBatch?: (progress: {
    scanId: string;
    checkpoint: string[];
  }) => void | Promise<void>;
}

export interface ScanCounters {
  seen: number;
  unchanged: number;
  added: number;
  changed: number;
  /** Hash and inspection copied from another row of the same file (same device, inode, size and mtime). */
  reused: number;
  hashed: number;
  corrupt: number;
  unreadable: number;
  restored: number;
  fileIdChanged: number;
  symlinks: number;
  skippedPermission: number;
  skippedVanished: number;
  undecodable: number;
  moved: number;
  unseen: number;
  missing: number;
  missingHeld: number;
  duplicateGroups: number;
  /** dry-run only */
  wouldInspect: number;
  wouldBeUnseen: number;
}

export interface ScanResult {
  scanId: string;
  rootId: string;
  mode: ScanMode;
  status: ScanStatus;
  resumed: boolean;
  counters: ScanCounters;
  message?: string;
}

export class ScanInProgressError extends Error {}

const emptyCounters = (): ScanCounters => ({
  seen: 0,
  unchanged: 0,
  added: 0,
  changed: 0,
  reused: 0,
  hashed: 0,
  corrupt: 0,
  unreadable: 0,
  restored: 0,
  fileIdChanged: 0,
  symlinks: 0,
  skippedPermission: 0,
  skippedVanished: 0,
  undecodable: 0,
  moved: 0,
  unseen: 0,
  missing: 0,
  missingHeld: 0,
  duplicateGroups: 0,
  wouldInspect: 0,
  wouldBeUnseen: 0,
});

/** Directories or files that could not be read in this scan. Rows under them are neither seen nor unseen. */
const MAX_SKIPPED = 1000;

interface Checkpoint {
  after?: string[];
  skipped: string[];
  skippedOverflow: boolean;
  seenExisting: number;
}

interface RootRow {
  id: string;
  label: string;
  path: string;
  enabled: boolean;
  grace_seconds: number;
  excluded_names: string[];
}

interface ExistingRow {
  id: string;
  relative_path: string;
  size_bytes: string;
  mtime_ns: string;
  file_id: string | null;
  sha256: string | null;
  inspector_version: number;
  missing_since: Date | null;
}

type FileEvent = Extract<WalkEvent, { kind: "file" }>;

interface Inspected {
  sha256: string | null;
  archiveStatus: "valid" | "corrupt" | "unreadable";
  pageCount: number | null;
  problems: unknown[];
  comicinfo: unknown;
  inspectorVersion: number;
}

const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN";

function comicInfoSummary(inspection: CbzInspection) {
  const { comicInfo } = inspection;
  if (comicInfo.status === "absent") return null;
  return {
    status: comicInfo.status,
    entryName: comicInfo.entryName,
    fields: comicInfo.document?.fields,
    pages: comicInfo.document?.pages?.length,
    unknown: comicInfo.document?.unknown.map((u) => u.path),
    invalid: comicInfo.document?.invalid.map((i) => i.path),
    warnings: comicInfo.warnings,
  };
}

/** Hashes and inspects one file, then checks it did not change meanwhile. Never throws for file-level problems. */
async function inspectFile(
  file: FileEvent,
  options: ScanOptions,
): Promise<Inspected | "vanished"> {
  try {
    const sha256 = await sha256File(file.absolutePath, {
      bytesPerSecond: options.hashBytesPerSecond,
    });
    const inspection = await inspectCbz(file.absolutePath);
    const after = await lstat(file.absolutePath, { bigint: true });
    if (after.size !== file.stat.size || after.mtimeNs !== file.stat.mtimeNs) {
      return {
        sha256: null,
        archiveStatus: "unreadable",
        pageCount: null,
        problems: [
          {
            code: "changed-while-reading",
            severity: "error",
            message:
              "the file changed while it was read; it is read again next scan",
          },
        ],
        comicinfo: null,
        inspectorVersion: RETRY_INSPECTION,
      };
    }
    return {
      sha256,
      archiveStatus: inspection.valid ? "valid" : "corrupt",
      pageCount: inspection.pages.length,
      problems: inspection.problems.slice(0, 50),
      comicinfo: comicInfoSummary(inspection),
      inspectorVersion: INSPECTOR_VERSION,
    };
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT") return "vanished";
    return {
      sha256: null,
      archiveStatus: "unreadable",
      pageCount: null,
      problems: [
        {
          code: "unreadable",
          severity: "error",
          message: `cannot be read (${code})`,
        },
      ],
      comicinfo: null,
      inspectorVersion: RETRY_INSPECTION,
    };
  }
}

/** SQL condition excluding rows under the skipped prefixes ($n is a text[] of LIKE patterns, $n+1 the exact paths). */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);
function skippedPatterns(checkpoint: Checkpoint) {
  return {
    exact: checkpoint.skipped,
    like: checkpoint.skipped.map((p) => likeEscape(p) + "/%"),
  };
}

async function rootAvailable(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function scanRoot(
  rootId: string,
  options: ScanOptions = {},
): Promise<ScanResult> {
  const mode = options.mode ?? "incremental";
  const batchSize = options.batchSize ?? 250;
  const concurrency = options.concurrency ?? 2;
  const root: RootRow | undefined = (
    await pool.query(
      `SELECT id, label, path, enabled, extract(epoch FROM missing_grace)::float8 AS grace_seconds, excluded_names
       FROM library_roots WHERE id = $1`,
      [rootId],
    )
  ).rows[0];
  if (!root) throw new Error("Unknown library root " + rootId);
  if (!root.enabled)
    throw new Error(`Library root '${root.label}' is disabled`);

  if (!(await rootAvailable(root.path))) {
    return recordUnavailable(root, mode, "the root cannot be read");
  }

  // Start, or resume an interrupted scan of the same mode from its checkpoint.
  const running = (
    await pool.query(
      `SELECT id, mode, checkpoint, counters, heartbeat_at < now() - make_interval(secs => $2) AS stale
       FROM scan_jobs WHERE root_id = $1 AND status = 'running'`,
      [rootId, (options.staleAfterMs ?? 600_000) / 1000],
    )
  ).rows[0];
  let scanId: string;
  let checkpoint: Checkpoint = {
    skipped: [],
    skippedOverflow: false,
    seenExisting: 0,
  };
  let counters = emptyCounters();
  let resumed = false;
  if (running && !running.stale)
    throw new ScanInProgressError(
      `a scan of '${root.label}' is already running (${running.id})`,
    );
  if (running && running.mode === mode) {
    scanId = running.id;
    checkpoint = { ...checkpoint, ...running.checkpoint };
    counters = { ...counters, ...running.counters };
    resumed = true;
    await pool.query(
      "UPDATE scan_jobs SET heartbeat_at = now() WHERE id = $1",
      [scanId],
    );
  } else {
    if (running)
      await pool.query(
        `UPDATE scan_jobs SET status = 'failed', completed_at = now(),
           error = 'superseded by a ' || $2 || ' scan after it stopped responding' WHERE id = $1`,
        [running.id, mode],
      );
    try {
      scanId = (
        await pool.query(
          "INSERT INTO scan_jobs (root_id, mode, status) VALUES ($1, $2, 'running') RETURNING id",
          [rootId, mode],
        )
      ).rows[0].id;
    } catch (error) {
      if (codeOf(error) === "23505")
        throw new ScanInProgressError(
          `a scan of '${root.label}' is already running`,
        );
      throw error;
    }
  }

  const finish = async (status: ScanStatus, message?: string) => {
    await pool.query(
      `UPDATE scan_jobs SET status = $2, error = $3, counters = $4, checkpoint = $5,
         completed_at = now(), heartbeat_at = now() WHERE id = $1`,
      [scanId, status, message ?? null, counters, checkpoint],
    );
    if (status === "root-unavailable")
      await pool.query(
        "UPDATE library_roots SET last_unavailable_at = now() WHERE id = $1",
        [rootId],
      );
    return { scanId, rootId, mode, status, resumed, counters, message };
  };

  const addSkipped = (relativePath: string) => {
    if (checkpoint.skipped.includes(relativePath)) return;
    if (checkpoint.skipped.length >= MAX_SKIPPED)
      checkpoint.skippedOverflow = true;
    else checkpoint.skipped.push(relativePath);
  };

  const processBatch = async (files: FileEvent[]) => {
    const paths = files.map((f) => f.relativePath);
    const existing = new Map<string, ExistingRow>(
      (
        await pool.query(
          `SELECT id, relative_path, size_bytes::text, mtime_ns::text, file_id, sha256, inspector_version, missing_since
           FROM library_files WHERE root_id = $1 AND relative_path = ANY($2::text[])`,
          [rootId, paths],
        )
      ).rows.map((r: ExistingRow) => [r.relative_path, r]),
    );
    const unchanged: {
      id: string;
      fileId: string | null;
      restored: boolean;
    }[] = [];
    const work: { file: FileEvent; row?: ExistingRow }[] = [];
    for (const file of files) {
      const fp = statFingerprint(file.stat);
      const row = existing.get(file.relativePath);
      counters.seen++;
      if (row) checkpoint.seenExisting++;
      const same =
        row !== undefined &&
        row.size_bytes === fp.size.toString() &&
        row.mtime_ns === fp.mtimeNs.toString() &&
        row.inspector_version === INSPECTOR_VERSION;
      if (same && mode !== "full") {
        counters.unchanged++;
        if ((row.file_id ?? undefined) !== fp.fileId) counters.fileIdChanged++;
        unchanged.push({
          id: row.id,
          fileId: fp.fileId ?? null,
          restored: row.missing_since !== null,
        });
      } else work.push({ file, row });
    }

    if (mode === "dry-run") {
      // Nothing is hashed, inspected or written to library_files; only the job's progress is recorded.
      counters.wouldInspect += work.length;
      checkpoint.after = files[files.length - 1].segments;
      await pool.query(
        "UPDATE scan_jobs SET checkpoint = $2, counters = $3, heartbeat_at = now() WHERE id = $1",
        [scanId, checkpoint, counters],
      );
      await options.onBatch?.({ scanId, checkpoint: checkpoint.after });
      return;
    }

    // The same file under another name (a hard link, or a move not yet reconciled): reuse its hash and inspection.
    const fileIds = work
      .map((w) => statFingerprint(w.file.stat).fileId)
      .filter((id): id is string => id !== undefined);
    const reusable = new Map<string, Record<string, unknown>>();
    if (fileIds.length > 0 && mode !== "full") {
      for (const r of (
        await pool.query(
          `SELECT file_id, size_bytes::text, mtime_ns::text, sha256, archive_status, page_count, problems, comicinfo
           FROM library_files
           WHERE root_id = $1 AND file_id = ANY($2::text[]) AND sha256 IS NOT NULL AND inspector_version = $3`,
          [rootId, fileIds, INSPECTOR_VERSION],
        )
      ).rows)
        reusable.set(`${r.file_id}|${r.size_bytes}|${r.mtime_ns}`, r);
    }

    const results = await mapLimit(work, concurrency, async ({ file }) => {
      const fp = statFingerprint(file.stat);
      const reuse =
        fp.fileId !== undefined
          ? reusable.get(`${fp.fileId}|${fp.size}|${fp.mtimeNs}`)
          : undefined;
      if (reuse) {
        counters.reused++;
        return {
          sha256: reuse.sha256 as string,
          archiveStatus: reuse.archive_status as Inspected["archiveStatus"],
          pageCount: reuse.page_count as number | null,
          problems: reuse.problems as unknown[],
          comicinfo: reuse.comicinfo,
          inspectorVersion: INSPECTOR_VERSION,
        } satisfies Inspected;
      }
      const inspected = await inspectFile(file, options);
      if (inspected !== "vanished" && inspected.sha256) counters.hashed++;
      return inspected;
    });

    const records: Record<string, unknown>[] = [];
    const changedEvents: { id: string; detail: unknown }[] = [];
    const restoredIds: string[] = unchanged
      .filter((u) => u.restored)
      .map((u) => u.id);
    work.forEach(({ file, row }, i) => {
      const result = results[i];
      if (result === "vanished") {
        counters.seen--;
        if (row) checkpoint.seenExisting--;
        counters.skippedVanished++;
        addSkipped(file.relativePath);
        return;
      }
      const fp = statFingerprint(file.stat);
      if (result.archiveStatus === "corrupt") counters.corrupt++;
      if (result.archiveStatus === "unreadable") counters.unreadable++;
      if (row) {
        counters.changed++;
        if (row.missing_since !== null) restoredIds.push(row.id);
        changedEvents.push({
          id: row.id,
          detail: {
            before: {
              size: row.size_bytes,
              mtimeNs: row.mtime_ns,
              sha256: row.sha256,
            },
            after: {
              size: fp.size.toString(),
              mtimeNs: fp.mtimeNs.toString(),
              sha256: result.sha256,
            },
            full: mode === "full",
          },
        });
      } else counters.added++;
      records.push({
        relative_path: file.relativePath,
        size_bytes: fp.size.toString(),
        mtime_ns: fp.mtimeNs.toString(),
        file_id: fp.fileId ?? null,
        sha256: result.sha256,
        archive_status: result.archiveStatus,
        page_count: result.pageCount,
        problems: result.problems,
        comicinfo: result.comicinfo,
        path_evidence: pathEvidence(file.relativePath),
        inspector_version: result.inspectorVersion,
      });
    });

    checkpoint.after = files[files.length - 1].segments;
    counters.restored += restoredIds.length;
    await transaction(async (c) => {
      if (unchanged.length > 0)
        await c.query(
          `UPDATE library_files f SET last_seen_scan_id = $1, last_seen_at = now(), file_id = v.file_id,
             unseen_since = NULL, missing_since = NULL
           FROM unnest($2::uuid[], $3::text[]) AS v(id, file_id) WHERE f.id = v.id`,
          [scanId, unchanged.map((u) => u.id), unchanged.map((u) => u.fileId)],
        );
      if (records.length > 0)
        await c.query(
          `INSERT INTO library_files (root_id, relative_path, size_bytes, mtime_ns, file_id, sha256, archive_status,
             page_count, problems, comicinfo, path_evidence, inspector_version, first_seen_scan_id, last_seen_scan_id)
           SELECT $1, r.relative_path, r.size_bytes, r.mtime_ns, r.file_id, r.sha256, r.archive_status, r.page_count,
             coalesce(r.problems, '[]'), r.comicinfo, r.path_evidence, r.inspector_version, $2, $2
           FROM jsonb_to_recordset($3::jsonb) AS r(relative_path text, size_bytes bigint, mtime_ns bigint,
             file_id text, sha256 text, archive_status text, page_count integer, problems jsonb, comicinfo jsonb,
             path_evidence jsonb, inspector_version integer)
           ON CONFLICT (root_id, relative_path) DO UPDATE SET size_bytes = excluded.size_bytes,
             mtime_ns = excluded.mtime_ns, file_id = excluded.file_id, sha256 = excluded.sha256,
             archive_status = excluded.archive_status, page_count = excluded.page_count,
             problems = excluded.problems, comicinfo = excluded.comicinfo, path_evidence = excluded.path_evidence,
             inspector_version = excluded.inspector_version, last_seen_scan_id = excluded.last_seen_scan_id,
             last_seen_at = now(), inspected_at = now(), unseen_since = NULL, missing_since = NULL`,
          [rootId, scanId, JSON.stringify(records)],
        );
      if (changedEvents.length > 0)
        await insertEvents(c, scanId, "changed", changedEvents);
      if (restoredIds.length > 0)
        await insertEvents(
          c,
          scanId,
          "restored",
          restoredIds.map((id) => ({ id, detail: {} })),
        );
      await c.query(
        "UPDATE scan_jobs SET checkpoint = $2, counters = $3, heartbeat_at = now() WHERE id = $1",
        [scanId, checkpoint, counters],
      );
    });
    await options.onBatch?.({ scanId, checkpoint: checkpoint.after });
  };

  try {
    let batch: FileEvent[] = [];
    for await (const event of walkLibrary(root.path, {
      after: checkpoint.after,
      excludedNames: root.excluded_names,
    })) {
      if (event.kind === "file") {
        batch.push(event);
        if (batch.length >= batchSize) {
          await processBatch(batch);
          batch = [];
        }
      } else if (event.kind === "skipped") {
        if (event.reason === "permission") counters.skippedPermission++;
        else counters.skippedVanished++;
        addSkipped(event.relativePath);
      } else if (event.kind === "symlink") counters.symlinks++;
      else counters.undecodable++;
    }
    if (batch.length > 0) await processBatch(batch);
  } catch (error) {
    if (error instanceof RootUnavailableError)
      return finish("root-unavailable", error.message);
    if (error instanceof WalkInterruptedError) {
      const available = await rootAvailable(root.path);
      return finish(
        available ? "failed" : "root-unavailable",
        `the scan stopped: ${error.message}; nothing was marked missing`,
      );
    }
    // Anything else (database outage, crash): the job stays running and is resumed from its checkpoint.
    throw error;
  }

  // The root must still be there before anything is concluded from what was not seen.
  if (!(await rootAvailable(root.path)))
    return finish(
      "root-unavailable",
      "the root became unreadable during the scan; nothing was marked missing",
    );

  const present = Number(
    (
      await pool.query(
        "SELECT count(*) FROM library_files WHERE root_id = $1 AND missing_since IS NULL",
        [rootId],
      )
    ).rows[0].count,
  );
  if (counters.seen === 0 && present > 0 && !options.allowMassMissing)
    return finish(
      "root-unavailable",
      `the root holds no CBZ files although ${present} were present before; treated as offline (an empty mount point), nothing was marked missing`,
    );

  if (mode === "dry-run") {
    counters.wouldBeUnseen = Math.max(0, present - checkpoint.seenExisting);
    return finish("completed");
  }

  const skipped = skippedPatterns(checkpoint);
  const notSkipped = `NOT (relative_path = ANY($3::text[]) OR relative_path LIKE ANY($4::text[]))`;
  let message: string | undefined;
  await transaction(async (c) => {
    // Moves: a file first seen in this scan whose content matches exactly one file no longer at its old path.
    await c.query(
      `CREATE TEMP TABLE scan_moves ON COMMIT DROP AS
       WITH fresh AS (
         SELECT * FROM library_files WHERE root_id = $1 AND first_seen_scan_id = $2 AND sha256 IS NOT NULL
       ), gone AS (
         SELECT * FROM library_files
         WHERE root_id = $1 AND last_seen_scan_id <> $2 AND sha256 IS NOT NULL AND ${notSkipped}
       ), fresh1 AS (
         SELECT * FROM fresh WHERE (sha256, size_bytes) IN (SELECT sha256, size_bytes FROM fresh GROUP BY 1, 2 HAVING count(*) = 1)
       ), gone1 AS (
         SELECT * FROM gone WHERE (sha256, size_bytes) IN (SELECT sha256, size_bytes FROM gone GROUP BY 1, 2 HAVING count(*) = 1)
       )
       SELECT g.id AS gone_id, g.relative_path AS from_path, g.missing_since IS NOT NULL AS was_missing,
         f.id AS fresh_id, f.relative_path AS to_path, f.size_bytes, f.mtime_ns, f.file_id, f.archive_status,
         f.page_count, f.problems, f.comicinfo, f.path_evidence, f.inspector_version
       FROM fresh1 f JOIN gone1 g USING (sha256, size_bytes)`,
      [rootId, scanId, skipped.exact, skipped.like],
    );
    await c.query(
      "DELETE FROM library_files f USING scan_moves m WHERE f.id = m.fresh_id",
    );
    const moved = await c.query(
      `UPDATE library_files g SET relative_path = m.to_path, size_bytes = m.size_bytes, mtime_ns = m.mtime_ns,
         file_id = m.file_id, archive_status = m.archive_status, page_count = m.page_count, problems = m.problems,
         comicinfo = m.comicinfo, path_evidence = m.path_evidence, inspector_version = m.inspector_version,
         last_seen_scan_id = $1, last_seen_at = now(), unseen_since = NULL, missing_since = NULL
       FROM scan_moves m WHERE g.id = m.gone_id`,
      [scanId],
    );
    await c.query(
      `INSERT INTO library_file_events (file_id, scan_id, kind, detail)
       SELECT gone_id, $1, 'moved', jsonb_build_object('from', from_path, 'to', to_path, 'wasMissing', was_missing)
       FROM scan_moves`,
      [scanId],
    );
    counters.moved += moved.rowCount ?? 0;
    counters.added -= moved.rowCount ?? 0;
    await c.query(
      `INSERT INTO library_file_events (file_id, scan_id, kind, detail)
       SELECT id, $2, 'added', jsonb_build_object('path', relative_path)
       FROM library_files WHERE root_id = $1 AND first_seen_scan_id = $2`,
      [rootId, scanId],
    );

    // Unseen, then missing after the grace period, unless too much disappeared at once or skipped areas are unknown.
    const vanished = Number(
      (
        await c.query(
          `SELECT count(*) FROM library_files
           WHERE root_id = $1 AND last_seen_scan_id <> $2 AND missing_since IS NULL AND ${notSkipped}`,
          [rootId, scanId, skipped.exact, skipped.like],
        )
      ).rows[0].count,
    );
    const fraction = options.massMissingFraction ?? 0.5;
    if (checkpoint.skippedOverflow) {
      counters.missingHeld = vanished;
      message = `more than ${MAX_SKIPPED} paths could not be read; nothing was marked unseen or missing`;
    } else if (
      !options.allowMassMissing &&
      present > 0 &&
      vanished / present > fraction
    ) {
      counters.missingHeld = vanished;
      message = `${vanished} of ${present} files were not found; held as a likely mount or permission problem. Rescan with allowMassMissing to accept it`;
    } else {
      const unseen = await c.query(
        `WITH u AS (
           UPDATE library_files SET unseen_since = now()
           WHERE root_id = $1 AND last_seen_scan_id <> $2 AND unseen_since IS NULL AND missing_since IS NULL
             AND ${notSkipped}
           RETURNING id)
         INSERT INTO library_file_events (file_id, scan_id, kind) SELECT id, $2, 'unseen' FROM u`,
        [rootId, scanId, skipped.exact, skipped.like],
      );
      counters.unseen += unseen.rowCount ?? 0;
      const missing = await c.query(
        `WITH m AS (
           UPDATE library_files SET missing_since = now()
           WHERE root_id = $1 AND last_seen_scan_id <> $2 AND missing_since IS NULL AND unseen_since IS NOT NULL
             AND unseen_since <= now() - make_interval(secs => $5) AND ${notSkipped}
           RETURNING id)
         INSERT INTO library_file_events (file_id, scan_id, kind) SELECT id, $2, 'missing' FROM m`,
        [rootId, scanId, skipped.exact, skipped.like, root.grace_seconds],
      );
      counters.missing += missing.rowCount ?? 0;
    }
    counters.duplicateGroups = Number(
      (
        await c.query(
          `SELECT count(*) FROM (SELECT sha256 FROM library_files
             WHERE missing_since IS NULL AND sha256 IS NOT NULL GROUP BY sha256 HAVING count(*) > 1) d`,
        )
      ).rows[0].count,
    );
    await c.query(
      "UPDATE library_roots SET last_completed_scan_at = now() WHERE id = $1",
      [rootId],
    );
  });
  return finish("completed", message);
}

async function insertEvents(
  c: pg.PoolClient,
  scanId: string,
  kind: string,
  events: { id: string; detail: unknown }[],
) {
  await c.query(
    `INSERT INTO library_file_events (file_id, scan_id, kind, detail)
     SELECT e.id, $1, $2, e.detail FROM jsonb_to_recordset($3::jsonb) AS e(id uuid, detail jsonb)`,
    [scanId, kind, JSON.stringify(events)],
  );
}

async function recordUnavailable(
  root: RootRow,
  mode: ScanMode,
  message: string,
): Promise<ScanResult> {
  const id = (
    await pool.query(
      `INSERT INTO scan_jobs (root_id, mode, status, error, completed_at)
       VALUES ($1, $2, 'root-unavailable', $3, now()) RETURNING id`,
      [root.id, mode, message],
    )
  ).rows[0].id;
  await pool.query(
    "UPDATE library_roots SET last_unavailable_at = now() WHERE id = $1",
    [root.id],
  );
  return {
    scanId: id,
    rootId: root.id,
    mode,
    status: "root-unavailable",
    resumed: false,
    counters: emptyCounters(),
    message,
  };
}
