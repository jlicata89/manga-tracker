import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type pg from "pg";
import { inspectHandle, type CbzInspection } from "../comicinfo/index.ts";
import { pool, transaction } from "../db/index.ts";
import { pathEvidence } from "./evidence.ts";
import { mapLimit, statFingerprint } from "./fingerprint.ts";
import { classifyReadError, openContained, sha256Handle } from "./read.ts";
import {
  ListingUnsupportedError,
  RootUnavailableError,
  WalkInterruptedError,
  canListByHandle,
  fdPath,
  openRoot,
  walkLibrary,
  type WalkEvent,
} from "./walk.ts";

export { ListingUnsupportedError };

// The incremental, read-only library scanner (MANGA-004, spec section 5). It reads files and writes only database
// rows: it never opens a library file for writing, never renames or deletes one, and never changes ownership. A
// file that disappears is first "unseen", then "missing" after a completed scan, the root's grace period and a root
// availability check. An unreadable, replaced or failing root is never taken as an empty one.

/**
 * Bumped when inspection results change meaning, so stored rows are re-inspected. 0 marks rows to retry.
 * 2 (MANGA-008): the ComicInfo summary keeps the value of a v2.1 GTIN element, the ISBN evidence matching reads.
 */
export const INSPECTOR_VERSION = 2;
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
  /** A scan that would make more than this fraction of previously known files unseen is held (default 0.5). */
  massMissingFraction?: number;
  /** Mark files unseen even when the mass-disappearance guard would hold them. */
  allowMassMissing?: boolean;
  /** A running scan whose heartbeat is older than this may be taken over and resumed (default 10 min). */
  staleAfterMs?: number;
  /** How often a running scan renews its heartbeat (default 30 s). */
  heartbeatMs?: number;
  /** Unreadable paths remembered per scan; beyond this nothing is marked moved, unseen or missing (default 1000). */
  maxSkipped?: number;
  /** Called after each committed batch. Tests use it to simulate a crash between batches. */
  onBatch?: (progress: {
    scanId: string;
    checkpoint: string[];
  }) => void | Promise<void>;
  /** Test seam: runs after the root is verified and the job claimed, before the walk starts. */
  beforeWalk?: () => Promise<void>;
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
  /** Files that became a link, or whose real path left the root, between the walk and the read. Not read. */
  replaced: number;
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
/** This scan was taken over by another caller (its heartbeat had gone stale); it stops without writing more. */
export class ScanLeaseLostError extends Error {}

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
  replaced: 0,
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

interface Checkpoint {
  after?: string[];
  /** Directories or files that could not be read in this scan. Rows under them are never moved, unseen or missing. */
  skipped: string[];
  skippedOverflow: boolean;
  /** Rows that were present (not missing) before this scan and were seen by it. */
  seenPresent: number;
  /** Device and inode of the root when the scan started; a resume on a different root starts over. */
  rootIdentity?: string;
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
type OpenRoot = Awaited<ReturnType<typeof openRoot>>;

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

const retryLater = (code: string, message: string): Inspected => ({
  sha256: null,
  archiveStatus: "unreadable",
  pageCount: null,
  problems: [{ code, severity: "error", message }],
  comicinfo: null,
  inspectorVersion: RETRY_INSPECTION,
});

// Identifier elements the pinned v2.0 schema does not define but matching reads as evidence (v2.1 GTIN: an ISBN or
// EAN). Only their text is kept, capped; they are never written back.
const IDENTIFIER_ELEMENTS = ["GTIN"] as const;

function comicInfoSummary(inspection: CbzInspection) {
  const { comicInfo } = inspection;
  if (comicInfo.status === "absent") return null;
  const identifiers = Object.fromEntries(
    IDENTIFIER_ELEMENTS.flatMap((name) => {
      const value = comicInfo.document?.unknown
        .find((u) => u.path === name)
        ?.value.trim()
        .slice(0, 200);
      return value ? [[name, value]] : [];
    }),
  );
  return {
    status: comicInfo.status,
    entryName: comicInfo.entryName,
    fields: comicInfo.document?.fields,
    pages: comicInfo.document?.pages?.length,
    unknown: comicInfo.document?.unknown.map((u) => u.path),
    invalid: comicInfo.document?.invalid.map((i) => i.path),
    identifiers,
    warnings: comicInfo.warnings,
  };
}

/**
 * Hashes and inspects one file through a single handle, opened from the verified root's open handle without following a
 * final link and checked to be the file the walk saw, inside the root. Permission problems become a retryable
 * "unreadable" row; any other I/O error stops the scan (WalkInterruptedError), because a failing share must not lead to
 * files being marked missing.
 */
async function inspectFile(
  file: FileEvent,
  root: OpenRoot,
  options: ScanOptions,
  guard: () => void,
): Promise<Inspected | "vanished" | "replaced"> {
  const opened = await openContained(
    `${fdPath(root.handle)}/${file.relativePath}`,
    root.real,
    file.stat,
  );
  if ("failure" in opened) {
    if (opened.failure === "vanished") return "vanished";
    if (opened.failure === "replaced") return "replaced";
    if (opened.failure === "permission")
      return retryLater("unreadable", `cannot be read (${opened.code})`);
    throw new WalkInterruptedError(
      opened.code,
      `cannot read '${file.relativePath}' (${opened.code})`,
    );
  }
  const { handle } = opened;
  try {
    const sha256 = await sha256Handle(handle, {
      bytesPerSecond: options.hashBytesPerSecond,
      signal: guard,
    });
    guard();
    const inspection = await inspectHandle(handle, file.absolutePath);
    const after = await handle.stat({ bigint: true });
    if (after.size !== file.stat.size || after.mtimeNs !== file.stat.mtimeNs)
      return retryLater(
        "changed-while-reading",
        "the file changed while it was read; it is read again next scan",
      );
    return {
      sha256,
      archiveStatus: inspection.valid ? "valid" : "corrupt",
      pageCount: inspection.pages.length,
      problems: inspection.problems.slice(0, 50),
      comicinfo: comicInfoSummary(inspection),
      inspectorVersion: INSPECTOR_VERSION,
    };
  } catch (error) {
    if (error instanceof ScanLeaseLostError) throw error;
    const failure = classifyReadError(error);
    if (failure === "vanished") return "vanished";
    if (failure === "replaced") return "replaced";
    if (failure === "permission")
      return retryLater("unreadable", `cannot be read (${codeOf(error)})`);
    throw new WalkInterruptedError(
      codeOf(error),
      `cannot read '${file.relativePath}' (${codeOf(error)}: ${(error as Error).message})`,
    );
  } finally {
    await handle.close();
  }
}

/** SQL patterns for rows under the skipped prefixes: exact paths and LIKE patterns for their contents. */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);
function skippedPatterns(checkpoint: Checkpoint) {
  return {
    exact: checkpoint.skipped,
    like: checkpoint.skipped.map((p) => likeEscape(p) + "/%"),
  };
}
const NOT_SKIPPED = `NOT (relative_path = ANY($3::text[]) OR relative_path LIKE ANY($4::text[]))`;

/** The root's device and inode, or undefined when it is not a readable directory. */
async function rootIdentityOf(path: string): Promise<string | undefined> {
  try {
    const s = await stat(path, { bigint: true });
    return s.isDirectory() ? `${s.dev}:${s.ino}` : undefined;
  } catch {
    return undefined;
  }
}

export async function scanRoot(
  rootId: string,
  options: ScanOptions = {},
): Promise<ScanResult> {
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

  // Without a verified handle listing the walk cannot guarantee containment; refuse before any job is recorded.
  if (!(await canListByHandle())) throw new ListingUnsupportedError();

  // The root is verified once, here: its real path is opened and its device and inode are read from that open handle.
  // The walk and every file read go through the handle, so a root replaced or remounted after this point, however late
  // in the scan, is never listed, read or indexed.
  const verified = await openRoot(root.path).catch(() => undefined);
  if (!verified)
    return recordUnavailable(
      root,
      options.mode ?? "incremental",
      "the root cannot be read",
    );
  try {
    return await scanVerifiedRoot(root, verified, options);
  } finally {
    await verified.handle.close();
  }
}

async function scanVerifiedRoot(
  root: RootRow,
  verified: OpenRoot,
  options: ScanOptions,
): Promise<ScanResult> {
  const rootId = root.id;
  const mode = options.mode ?? "incremental";
  const batchSize = options.batchSize ?? 250;
  const concurrency = options.concurrency ?? 2;
  const maxSkipped = options.maxSkipped ?? 1000;
  const identity = `${verified.dev}:${verified.ino}`;

  // Take over a stale running scan atomically: only the caller whose UPDATE matches gets the new lease.
  const lease = randomUUID();
  const claimed = (
    await pool.query(
      `UPDATE scan_jobs SET lease = $3, heartbeat_at = now()
       WHERE root_id = $1 AND status = 'running' AND heartbeat_at < now() - make_interval(secs => $2)
       RETURNING id, mode, checkpoint, counters`,
      [rootId, (options.staleAfterMs ?? 600_000) / 1000, lease],
    )
  ).rows[0];
  let scanId: string | undefined;
  let checkpoint: Checkpoint = {
    skipped: [],
    skippedOverflow: false,
    seenPresent: 0,
    rootIdentity: identity,
  };
  let counters = emptyCounters();
  let resumed = false;
  if (claimed) {
    const previous: Checkpoint = { ...checkpoint, ...claimed.checkpoint };
    if (claimed.mode === mode && previous.rootIdentity === identity) {
      scanId = claimed.id as string;
      checkpoint = previous;
      counters = { ...counters, ...claimed.counters };
      resumed = true;
    } else
      await pool.query(
        `UPDATE scan_jobs SET status = 'failed', completed_at = now(), error = $3
         WHERE id = $1 AND lease = $2 AND status = 'running'`,
        [
          claimed.id,
          lease,
          claimed.mode !== mode
            ? `superseded by a ${mode} scan after it stopped responding`
            : "the root was replaced or remounted since this scan started; a new scan starts from the beginning",
        ],
      );
  }
  if (!scanId) {
    try {
      scanId = (
        await pool.query(
          `INSERT INTO scan_jobs (root_id, mode, status, lease, checkpoint)
           VALUES ($1, $2, 'running', $3, $4) RETURNING id`,
          [rootId, mode, lease, checkpoint],
        )
      ).rows[0].id as string;
    } catch (error) {
      if (codeOf(error) === "23505")
        throw new ScanInProgressError(
          `a scan of '${root.label}' is already running`,
        );
      throw error;
    }
  }
  const id = scanId;

  // The lease is renewed in the background; if another caller has taken the scan over, work stops at the next check.
  let leaseLost = false;
  const lost = () =>
    new ScanLeaseLostError(
      `scan ${id} of '${root.label}' was taken over by another caller`,
    );
  const guard = () => {
    if (leaseLost) throw lost();
  };
  const heartbeat = setInterval(() => {
    pool
      .query(
        "UPDATE scan_jobs SET heartbeat_at = now() WHERE id = $1 AND lease = $2 AND status = 'running'",
        [id, lease],
      )
      .then(
        (r) => {
          if (r.rowCount === 0) leaseLost = true;
        },
        () => {},
      );
  }, options.heartbeatMs ?? 30_000);
  heartbeat.unref();

  /** Saves progress, failing if this caller no longer holds the lease. Runs inside the batch's transaction. */
  const saveProgress = async (c: pg.PoolClient | pg.Pool) => {
    const r = await c.query(
      `UPDATE scan_jobs SET checkpoint = $3, counters = $4, heartbeat_at = now()
       WHERE id = $1 AND lease = $2 AND status = 'running'`,
      [id, lease, checkpoint, counters],
    );
    if (r.rowCount === 0) {
      leaseLost = true;
      throw lost();
    }
  };

  const finish = async (status: ScanStatus, message?: string) => {
    const r = await pool.query(
      `UPDATE scan_jobs SET status = $3, error = $4, counters = $5, checkpoint = $6,
         completed_at = now(), heartbeat_at = now() WHERE id = $1 AND lease = $2 AND status = 'running'`,
      [id, lease, status, message ?? null, counters, checkpoint],
    );
    if (r.rowCount === 0) throw lost();
    if (status === "root-unavailable")
      await pool.query(
        "UPDATE library_roots SET last_unavailable_at = now() WHERE id = $1",
        [rootId],
      );
    return { scanId: id, rootId, mode, status, resumed, counters, message };
  };

  const addSkipped = (relativePath: string) => {
    if (checkpoint.skipped.includes(relativePath)) return;
    if (checkpoint.skipped.length >= maxSkipped)
      checkpoint.skippedOverflow = true;
    else checkpoint.skipped.push(relativePath);
  };

  const processBatch = async (files: FileEvent[]) => {
    guard();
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
      if (row && row.missing_since === null) checkpoint.seenPresent++;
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
    checkpoint.after = files[files.length - 1].segments;

    if (mode === "dry-run") {
      // Nothing is hashed, inspected or written to library_files; only the job's progress is recorded.
      counters.wouldInspect += work.length;
      await saveProgress(pool);
      await options.onBatch?.({ scanId: id, checkpoint: checkpoint.after });
      return;
    }

    // The same file under another name (a hard link, or a move not yet reconciled): reuse its hash and inspection.
    const fileIds = work
      .map((w) => statFingerprint(w.file.stat).fileId)
      .filter((fileId): fileId is string => fileId !== undefined);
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

    // mapLimit settles only after every read in flight has settled, so none outlives the root handle or this job. Once
    // one file fails, the others stop at their next check instead of reading to the end.
    const results = await mapLimit(
      work,
      concurrency,
      async ({ file }, stopped) => {
        const check = () => {
          guard();
          stopped.throwIfAborted();
        };
        check();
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
        const inspected = await inspectFile(file, verified, options, check);
        if (typeof inspected !== "string" && inspected.sha256)
          counters.hashed++;
        return inspected;
      },
    );

    const records: Record<string, unknown>[] = [];
    const changedEvents: { id: string; detail: unknown }[] = [];
    const restoredIds: string[] = unchanged
      .filter((u) => u.restored)
      .map((u) => u.id);
    work.forEach(({ file, row }, i) => {
      const result = results[i];
      if (result === "vanished" || result === "replaced") {
        // Not seen after all; its row (if any) is protected from being moved, unseen or missing in this scan.
        counters.seen--;
        if (row && row.missing_since === null) checkpoint.seenPresent--;
        if (result === "vanished") counters.skippedVanished++;
        else counters.replaced++;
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
    counters.restored += restoredIds.length;

    await transaction(async (c) => {
      await saveProgress(c); // first: fails, and rolls back, if the lease was lost
      if (unchanged.length > 0)
        await c.query(
          `UPDATE library_files f SET last_seen_scan_id = $1, last_seen_at = now(), file_id = v.file_id,
             unseen_since = NULL, missing_since = NULL
           FROM unnest($2::uuid[], $3::text[]) AS v(id, file_id) WHERE f.id = v.id`,
          [id, unchanged.map((u) => u.id), unchanged.map((u) => u.fileId)],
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
          [rootId, id, JSON.stringify(records)],
        );
      if (changedEvents.length > 0)
        await insertEvents(c, id, "changed", changedEvents);
      if (restoredIds.length > 0)
        await insertEvents(
          c,
          id,
          "restored",
          restoredIds.map((rowId) => ({ id: rowId, detail: {} })),
        );
    });
    await options.onBatch?.({ scanId: id, checkpoint: checkpoint.after });
  };

  try {
    try {
      let batch: FileEvent[] = [];
      await options.beforeWalk?.();
      for await (const event of walkLibrary(root.path, {
        expectedRoot: verified,
        after: checkpoint.after,
        excludedNames: root.excluded_names,
      })) {
        guard();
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
        else if (event.kind === "outside") {
          // A path that now leads outside the root: not indexed, and its row (if any) is protected in this scan.
          counters.replaced++;
          addSkipped(event.relativePath);
        } else counters.undecodable++;
      }
      if (batch.length > 0) await processBatch(batch);
    } catch (error) {
      if (error instanceof RootUnavailableError)
        return await finish("root-unavailable", error.message);
      if (error instanceof WalkInterruptedError) {
        const available = (await rootIdentityOf(root.path)) === identity;
        return await finish(
          available ? "failed" : "root-unavailable",
          `the scan stopped: ${error.message}; nothing was marked missing`,
        );
      }
      // Anything else (database outage, crash, lease lost): the job stays running and can be resumed.
      throw error;
    }
    guard();

    // The same root must still be there before anything is concluded from what was not seen.
    if ((await rootIdentityOf(root.path)) !== identity)
      return await finish(
        "root-unavailable",
        "the root became unreadable or was replaced during the scan; nothing was marked missing",
      );

    const skipped = skippedPatterns(checkpoint);
    // Keep every earlier row for the empty-root and mass-disappearance checks, including files indexed
    // by an interrupted first scan. Also protect the last reconciled population separately: a held scan
    // indexes new paths, and counting those additions alone could lift the hold on the next rescan.
    // On an interrupted first scan there may be no reconciled paths yet. Keep the original
    // interrupted population distinct from additions indexed by later held scans.
    const populationCounts = `count(*) AS total, count(*) FILTER (WHERE reconciled) AS settled,
      count(*) FILTER (WHERE first_seen_scan_id IN (
        SELECT id FROM scan_jobs WHERE root_id = $1 AND status = 'failed'
      )) AS interrupted`;
    const present = (
      await pool.query(
        `SELECT ${populationCounts}
         FROM library_files
         WHERE root_id = $1 AND missing_since IS NULL AND first_seen_scan_id <> $2`,
        [rootId, id],
      )
    ).rows[0];
    const baseline = Number(present.total);
    const established = Number(present.settled) > 0;
    const cohort = established ? "settled" : "interrupted";
    const protectedBaseline = Number(present[cohort]);
    if (counters.seen === 0 && baseline > 0 && !options.allowMassMissing)
      return await finish(
        "root-unavailable",
        `the root holds no CBZ files although ${baseline} were present before; treated as offline (an empty mount point), nothing was marked missing`,
      );

    if (mode === "dry-run") {
      if (checkpoint.skippedOverflow) counters.missingHeld = baseline;
      else {
        // The same population a real scan would consider: present rows outside skipped paths.
        const eligible = Number(
          (
            await pool.query(
              `SELECT count(*) FROM library_files
               WHERE root_id = $1 AND $2::uuid IS NOT NULL AND missing_since IS NULL AND ${NOT_SKIPPED}`,
              [rootId, id, skipped.exact, skipped.like],
            )
          ).rows[0].count,
        );
        counters.wouldBeUnseen = Math.max(0, eligible - checkpoint.seenPresent);
      }
      return await finish("completed");
    }

    let message: string | undefined;
    await transaction(async (c) => {
      const owned = await c.query(
        "SELECT 1 FROM scan_jobs WHERE id = $1 AND lease = $2 AND status = 'running' FOR UPDATE",
        [id, lease],
      );
      if (owned.rowCount === 0) throw lost();

      // Decide first, from what was absent before any reconciliation, whether this scan may change anything about
      // absent files at all: no move, unseen or missing is applied when the scan is held.
      const absentRows = (
        await c.query(
          `SELECT ${populationCounts}
           FROM library_files
           WHERE root_id = $1 AND last_seen_scan_id <> $2 AND missing_since IS NULL AND ${NOT_SKIPPED}`,
          [rootId, id, skipped.exact, skipped.like],
        )
      ).rows[0];
      const absent = Number(absentRows.total);
      const protectedAbsent = Number(absentRows[cohort]);
      const fraction = options.massMissingFraction ?? 0.5;
      const massMissing = baseline > 0 && absent / baseline > fraction;
      const protectedMassMissing =
        protectedBaseline > 0 && protectedAbsent / protectedBaseline > fraction;
      // Held is its own decision: an overflow holds the scan even when no previously present row is absent, since
      // already-missing rows are still move candidates and must not be reassigned on an incomplete walk.
      let held = false;
      if (checkpoint.skippedOverflow) {
        held = true;
        counters.missingHeld = absent;
        message = `more than ${maxSkipped} paths could not be read; nothing was marked moved, unseen or missing`;
      } else if (
        !options.allowMassMissing &&
        (massMissing || protectedMassMissing)
      ) {
        held = true;
        counters.missingHeld = absent;
        const affected = massMissing
          ? `${absent} of ${baseline} previously present files`
          : `${protectedAbsent} of ${protectedBaseline} ${established ? "reconciled" : "previously indexed"} files`;
        message = `${affected} were not found at their paths. The scan was held for a likely mount or permission problem. No moves, unseen or missing files were recorded. Rescan with --allow-mass-missing to accept it.`;
      }

      if (!held) {
        // Rows not yet reconciled (first seen by this scan, or by an earlier scan that failed or was held) and seen
        // now: candidates for moves and "added" events. A move is therefore never stranded by an unfinished scan.
        await c.query(
          `CREATE TEMP TABLE scan_fresh ON COMMIT DROP AS
           SELECT * FROM library_files WHERE root_id = $1 AND last_seen_scan_id = $2 AND NOT reconciled`,
          [rootId, id],
        );
        // Moves: a fresh file whose content matches exactly one file no longer at its old path.
        await c.query(
          `CREATE TEMP TABLE scan_moves ON COMMIT DROP AS
           WITH gone AS (
             SELECT * FROM library_files
             WHERE root_id = $1 AND last_seen_scan_id <> $2 AND sha256 IS NOT NULL AND ${NOT_SKIPPED}
           ), fresh1 AS (
             SELECT * FROM scan_fresh WHERE sha256 IS NOT NULL AND (sha256, size_bytes) IN
               (SELECT sha256, size_bytes FROM scan_fresh WHERE sha256 IS NOT NULL GROUP BY 1, 2 HAVING count(*) = 1)
           ), gone1 AS (
             SELECT * FROM gone WHERE (sha256, size_bytes) IN (SELECT sha256, size_bytes FROM gone GROUP BY 1, 2 HAVING count(*) = 1)
           )
           SELECT g.id AS gone_id, g.relative_path AS from_path, g.missing_since IS NOT NULL AS was_missing,
             f.id AS fresh_id, f.relative_path AS to_path, f.size_bytes, f.mtime_ns, f.file_id, f.archive_status,
             f.page_count, f.problems, f.comicinfo, f.path_evidence, f.inspector_version
           FROM fresh1 f JOIN gone1 g USING (sha256, size_bytes)`,
          [rootId, id, skipped.exact, skipped.like],
        );
        await c.query(
          // History recorded under the new path's row (by an unfinished scan) moves to the surviving row.
          "UPDATE library_file_events e SET file_id = m.gone_id FROM scan_moves m WHERE e.file_id = m.fresh_id",
        );
        await c.query(
          "DELETE FROM library_files f USING scan_moves m WHERE f.id = m.fresh_id",
        );
        await c.query(
          "DELETE FROM scan_fresh f USING scan_moves m WHERE f.id = m.fresh_id",
        );
        const moved = await c.query(
          `UPDATE library_files g SET relative_path = m.to_path, size_bytes = m.size_bytes, mtime_ns = m.mtime_ns,
             file_id = m.file_id, archive_status = m.archive_status, page_count = m.page_count, problems = m.problems,
             comicinfo = m.comicinfo, path_evidence = m.path_evidence, inspector_version = m.inspector_version,
             last_seen_scan_id = $1, last_seen_at = now(), unseen_since = NULL, missing_since = NULL,
             reconciled = true -- it may come from an unfinished first scan; the move settles it
           FROM scan_moves m WHERE g.id = m.gone_id`,
          [id],
        );
        await c.query(
          `INSERT INTO library_file_events (file_id, scan_id, kind, detail)
           SELECT gone_id, $1, 'moved', jsonb_build_object('from', from_path, 'to', to_path, 'wasMissing', was_missing)
           FROM scan_moves`,
          [id],
        );
        counters.moved += moved.rowCount ?? 0;
        const added = await c.query(
          `INSERT INTO library_file_events (file_id, scan_id, kind, detail)
           SELECT id, $1, 'added', jsonb_build_object('path', relative_path) FROM scan_fresh`,
          [id],
        );
        counters.added = added.rowCount ?? 0;
        await c.query(
          "UPDATE library_files f SET reconciled = true FROM scan_fresh s WHERE f.id = s.id",
        );

        // Unseen, then missing after the grace period.
        const unseen = await c.query(
          `WITH u AS (
             UPDATE library_files SET unseen_since = now()
             WHERE root_id = $1 AND last_seen_scan_id <> $2 AND unseen_since IS NULL AND missing_since IS NULL
               AND ${NOT_SKIPPED}
             RETURNING id)
           INSERT INTO library_file_events (file_id, scan_id, kind) SELECT id, $2, 'unseen' FROM u`,
          [rootId, id, skipped.exact, skipped.like],
        );
        counters.unseen += unseen.rowCount ?? 0;
        const missing = await c.query(
          `WITH m AS (
             UPDATE library_files SET missing_since = now()
             WHERE root_id = $1 AND last_seen_scan_id <> $2 AND missing_since IS NULL AND unseen_since IS NOT NULL
               AND unseen_since <= now() - make_interval(secs => $5) AND ${NOT_SKIPPED}
             RETURNING id)
           INSERT INTO library_file_events (file_id, scan_id, kind) SELECT id, $2, 'missing' FROM m`,
          [rootId, id, skipped.exact, skipped.like, root.grace_seconds],
        );
        counters.missing += missing.rowCount ?? 0;
      } else {
        // Held: new rows stay unreconciled, so a later accepted scan still finds their moves and records them.
        counters.added = 0;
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
      // The terminal state commits with the reconciliation, so a crash cannot leave it half-applied or repeat it.
      await c.query(
        `UPDATE scan_jobs SET status = 'completed', error = $2, counters = $3, checkpoint = $4,
           completed_at = now(), heartbeat_at = now() WHERE id = $1`,
        [id, message ?? null, counters, checkpoint],
      );
    });
    return {
      scanId: id,
      rootId,
      mode,
      status: "completed",
      resumed,
      counters,
      message,
    };
  } finally {
    clearInterval(heartbeat);
  }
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
