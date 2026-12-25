import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import pg from "pg";
import { buildZip, comicInfo, makePng, pages } from "./support/zip-builder";

// MANGA-004 acceptance on PostgreSQL: incremental rescans, renames, changes, offline roots, corrupt archives,
// duplicates, non-ASCII paths, resume after a crash, and the 100,000-file benchmark. Every file is synthetic and
// lives in a fresh temporary directory; no real library is mounted or read.

const url = new URL(process.env.DATABASE_URL!);
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const schema = "verify_library_" + randomUUID().replaceAll("-", "");
await admin.query("CREATE SCHEMA " + schema);
url.searchParams.set("options", "-c search_path=" + schema);
process.env.DATABASE_URL = url.href;
for (let i = 0; i < 2; i++)
  execFileSync(process.execPath, ["--import", "tsx", "packages/db/migrate.ts"]);
const { pool } = await import("../packages/db/index");
const { addRoot } = await import("../packages/library/roots");
const { scanRoot, ScanInProgressError, ScanLeaseLostError } =
  await import("../packages/library/scan");
type ScanResult = Awaited<ReturnType<typeof scanRoot>>;
const { RootConfigurationError } = await import("../packages/library/paths");
const { RootUnavailableError, canListByHandle, openRoot, walkLibrary } =
  await import("../packages/library/walk");

const workspace = await mkdtemp(join(tmpdir(), "mt-library-"));
test.after(async () => {
  await rm(workspace, { recursive: true, force: true });
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

const cbz = (seed: number, extra: Parameters<typeof buildZip>[0] = []) =>
  buildZip([
    ...pages(2).map((p, i) => ({ ...p, data: makePng(seed * 7 + i) })),
    ...extra,
  ]);

async function write(root: string, relative: string, bytes: Uint8Array) {
  const path = join(root, ...relative.split("/"));
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, bytes);
  return path;
}

async function newRoot(name: string, graceHours = 0) {
  const path = join(workspace, name);
  await mkdir(path, { recursive: true });
  const root = await addRoot({
    label: name,
    path,
    missingGraceHours: graceHours,
  });
  return { ...root, dir: path };
}

const rows = async (rootId: string) =>
  (
    await pool.query(
      `SELECT id, relative_path, sha256, archive_status, page_count, comicinfo, path_evidence, missing_since,
         unseen_since, inspected_at FROM library_files WHERE root_id = $1 ORDER BY relative_path`,
      [rootId],
    )
  ).rows;
const events = async (scanId: string) =>
  (
    await pool.query(
      "SELECT kind, detail FROM library_file_events WHERE scan_id = $1 ORDER BY id",
      [scanId],
    )
  ).rows;

test("migrations apply twice cleanly and add the library tables", async () => {
  execFileSync(process.execPath, ["--import", "tsx", "packages/db/migrate.ts"]);
  const tables = (
    await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1
         AND table_name IN ('library_roots', 'scan_jobs', 'library_files', 'library_file_events') ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.table_name);
  assert.deepEqual(tables, [
    "library_file_events",
    "library_files",
    "library_roots",
    "scan_jobs",
  ]);
});

test("roots must exist and may not overlap, also through a link", async () => {
  const base = join(workspace, "overlap");
  await mkdir(join(base, "inner"), { recursive: true });
  await addRoot({ label: "overlap", path: base });
  for (const path of [base, join(base, "inner"), workspace])
    await assert.rejects(
      addRoot({ label: "x-" + randomUUID(), path }),
      RootConfigurationError,
      path,
    );
  await symlink(base, join(workspace, "overlap-link"), "dir");
  await assert.rejects(
    addRoot({ label: "via-link", path: join(workspace, "overlap-link") }),
    /overlaps/,
  );
  await assert.rejects(
    addRoot({ label: "missing", path: join(workspace, "nope", "nope") }),
    /does not exist/,
  );
  await assert.rejects(
    addRoot({ label: "relative", path: "relative/path" }),
    /absolute/,
  );
});

test("a first scan indexes, hashes and inspects; corrupt archives, duplicates, non-ASCII paths and ComicInfo are handled", async () => {
  const root = await newRoot("first");
  await write(root.dir, "Series A/Series A v01 (2020).cbz", cbz(1));
  await write(
    root.dir,
    "Series A/Series A v02.cbz",
    cbz(2, [
      comicInfo(
        "<ComicInfo><Series>Series A</Series><Number>2</Number><Tags>keep</Tags></ComicInfo>",
      ),
    ]),
  );
  await write(root.dir, "進撃の巨人/進撃の巨人 第1巻.cbz", cbz(3));
  await write(root.dir, "copies/same as v01.cbz", cbz(1));
  await write(root.dir, "broken.cbz", Buffer.from("not a zip archive"));
  await write(root.dir, "notes.txt", Buffer.from("ignored"));

  const result = await scanRoot(root.id, { batchSize: 2 });
  assert.equal(result.status, "completed", result.message);
  assert.equal(result.counters.seen, 5);
  assert.equal(result.counters.added, 5);
  assert.equal(result.counters.hashed, 5);
  assert.equal(result.counters.corrupt, 1);
  assert.equal(result.counters.duplicateGroups, 1);

  const files = await rows(root.id);
  assert.deepEqual(
    files.map((f) => f.relative_path),
    [
      "Series A/Series A v01 (2020).cbz",
      "Series A/Series A v02.cbz",
      "broken.cbz",
      "copies/same as v01.cbz",
      "進撃の巨人/進撃の巨人 第1巻.cbz",
    ],
  );
  const byPath = new Map(files.map((f) => [f.relative_path, f]));
  assert.equal(byPath.get("broken.cbz").archive_status, "corrupt");
  assert.equal(byPath.get("Series A/Series A v01 (2020).cbz").page_count, 2);
  assert.equal(
    byPath.get("copies/same as v01.cbz").sha256,
    byPath.get("Series A/Series A v01 (2020).cbz").sha256,
    "byte duplicates share a hash; neither is removed",
  );
  const v02 = byPath.get("Series A/Series A v02.cbz");
  assert.equal(v02.comicinfo.status, "parsed");
  assert.deepEqual(v02.comicinfo.fields, { Series: "Series A", Number: "2" });
  assert.deepEqual(v02.comicinfo.unknown, ["Tags"]);
  assert.equal(
    byPath.get("Series A/Series A v01 (2020).cbz").path_evidence.volume,
    "1",
  );
  assert.equal(
    byPath.get("Series A/Series A v01 (2020).cbz").path_evidence.year,
    2020,
  );
  assert.deepEqual(
    (await events(result.scanId)).map((e) => e.kind),
    Array(5).fill("added"),
  );
});

test("an incremental rescan skips unchanged files; changes, additions and renames reconcile", async () => {
  const root = await newRoot("incremental");
  await write(root.dir, "a/one.cbz", cbz(10));
  await write(root.dir, "a/two.cbz", cbz(11));
  const changed = await write(root.dir, "a/three.cbz", cbz(12));
  await scanRoot(root.id);
  const before = await rows(root.id);

  const again = await scanRoot(root.id);
  assert.equal(again.counters.unchanged, 3);
  assert.equal(again.counters.hashed, 0, "unchanged files are not read");
  assert.deepEqual(
    (await rows(root.id)).map((r) => r.inspected_at.getTime()),
    before.map((r) => r.inspected_at.getTime()),
  );

  await writeFile(changed, cbz(13));
  const later = new Date(Date.now() + 60_000);
  await utimes(changed, later, later);
  await rename(join(root.dir, "a", "two.cbz"), join(root.dir, "b-moved.cbz"));
  await write(root.dir, "a/four.cbz", cbz(14));
  const result = await scanRoot(root.id);
  assert.equal(result.status, "completed", result.message);
  assert.equal(result.counters.changed, 1);
  assert.equal(result.counters.moved, 1);
  assert.equal(result.counters.added, 1);
  assert.equal(result.counters.unseen, 0, "a moved file is not unseen");
  assert.equal(result.counters.hashed, 2, "only the changed and new files");

  const after = await rows(root.id);
  const moved = after.find((r) => r.relative_path === "b-moved.cbz");
  assert.equal(
    moved.id,
    before.find((r) => r.relative_path === "a/two.cbz").id,
    "a moved file keeps its identity",
  );
  assert.equal(after.length, 4);
  assert.notEqual(
    after.find((r) => r.relative_path === "a/three.cbz").sha256,
    before.find((r) => r.relative_path === "a/three.cbz").sha256,
  );
  const kinds = (await events(result.scanId)).map((e) => e.kind).sort();
  assert.deepEqual(kinds, ["added", "changed", "moved"]);
  const move = (await events(result.scanId)).find((e) => e.kind === "moved");
  assert.deepEqual(
    { from: move.detail.from, to: move.detail.to },
    { from: "a/two.cbz", to: "b-moved.cbz" },
  );

  const full = await scanRoot(root.id, { mode: "full" });
  assert.equal(full.counters.hashed, 4, "a full scan re-reads everything");
  assert.equal(full.counters.changed, 4);
});

test("a deleted file is unseen, then missing after the grace period; it is restored when it returns", async () => {
  const graceful = await newRoot("graceful", 24);
  for (let i = 0; i < 4; i++)
    await write(graceful.dir, `v${i}.cbz`, cbz(20 + i));
  await scanRoot(graceful.id);
  await rename(join(graceful.dir, "v0.cbz"), join(workspace, "v0-away.cbz"));
  const first = await scanRoot(graceful.id);
  assert.equal(first.counters.unseen, 1);
  assert.equal(first.counters.missing, 0, "the grace period has not passed");
  const unseen = (await rows(graceful.id)).find(
    (r) => r.relative_path === "v0.cbz",
  );
  assert.ok(unseen.unseen_since);
  assert.equal(unseen.missing_since, null);

  const immediate = await newRoot("immediate", 0);
  for (let i = 0; i < 4; i++)
    await write(immediate.dir, `v${i}.cbz`, cbz(30 + i));
  await scanRoot(immediate.id);
  const away = join(workspace, "immediate-v1.cbz");
  await rename(join(immediate.dir, "v1.cbz"), away);
  const gone = await scanRoot(immediate.id);
  assert.equal(gone.counters.missing, 1);
  assert.equal((await rows(immediate.id)).length, 4, "no row is deleted");
  await rename(away, join(immediate.dir, "v1.cbz"));
  const back = await scanRoot(immediate.id);
  assert.equal(back.counters.restored, 1);
  assert.equal(
    (await rows(immediate.id)).filter((r) => r.missing_since).length,
    0,
  );
  assert.ok((await events(back.scanId)).some((e) => e.kind === "restored"));
});

test("an offline root never marks files missing; restoring it and rescanning recovers", async () => {
  const root = await newRoot("offline", 0);
  for (let i = 0; i < 5; i++) await write(root.dir, `s/v${i}.cbz`, cbz(40 + i));
  await scanRoot(root.id);
  const before = await rows(root.id);
  const parked = join(workspace, "offline-parked");

  // The share is gone: the root path does not exist.
  await rename(root.dir, parked);
  const unavailable = await scanRoot(root.id);
  assert.equal(unavailable.status, "root-unavailable");
  // An empty mount point where the share used to be.
  await mkdir(root.dir);
  const empty = await scanRoot(root.id);
  assert.equal(empty.status, "root-unavailable", empty.message);
  assert.deepEqual(await rows(root.id), before, "nothing changed");

  await rm(root.dir, { recursive: true });
  await rename(parked, root.dir);
  const restored = await scanRoot(root.id);
  assert.equal(restored.status, "completed", restored.message);
  assert.equal(restored.counters.unchanged, 5);
  assert.equal(restored.counters.unseen + restored.counters.missing, 0);
});

test("a mass disappearance is held until accepted; unreadable directories are never unseen", async () => {
  const root = await newRoot("mass", 0);
  for (let i = 0; i < 10; i++)
    await write(root.dir, `m/v${i}.cbz`, cbz(50 + i));
  await write(root.dir, "locked/keep.cbz", cbz(60));
  await scanRoot(root.id);
  for (let i = 0; i < 7; i++) await unlink(join(root.dir, "m", `v${i}.cbz`));
  const held = await scanRoot(root.id);
  assert.equal(held.status, "completed");
  assert.equal(held.counters.missingHeld, 7);
  assert.equal(held.counters.missing, 0);
  assert.match(held.message ?? "", /held/);
  const accepted = await scanRoot(root.id, { allowMassMissing: true });
  assert.equal(accepted.counters.missing, 7);

  if (process.getuid?.() !== 0) {
    await chmod(join(root.dir, "locked"), 0o000);
    try {
      const locked = await scanRoot(root.id);
      assert.equal(locked.counters.skippedPermission, 1);
      assert.equal(locked.counters.unseen, 0);
      const keep = (await rows(root.id)).find(
        (r) => r.relative_path === "locked/keep.cbz",
      );
      assert.equal(keep.unseen_since, null);
      assert.equal(keep.missing_since, null);
    } finally {
      await chmod(join(root.dir, "locked"), 0o755);
    }
  }
});

test("an interrupted scan resumes from its checkpoint without re-reading committed files", async () => {
  const root = await newRoot("resume", 0);
  for (let i = 0; i < 9; i++) await write(root.dir, `r/${i}.cbz`, cbz(70 + i));
  let batches = 0;
  await assert.rejects(
    scanRoot(root.id, {
      batchSize: 3,
      onBatch: () => {
        if (++batches === 2) throw new Error("simulated crash");
      },
    }),
    /simulated crash/,
  );
  await assert.rejects(scanRoot(root.id), ScanInProgressError);
  const resumed = await scanRoot(root.id, { batchSize: 3, staleAfterMs: 0 });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.status, "completed", resumed.message);
  assert.equal(resumed.counters.seen, 9);
  assert.equal(resumed.counters.hashed, 9, "each file was hashed once");
  assert.equal((await rows(root.id)).length, 9);
});

test("a dry run reports what a scan would do without indexing anything", async () => {
  const root = await newRoot("dry");
  for (let i = 0; i < 3; i++) await write(root.dir, `${i}.cbz`, cbz(80 + i));
  const dry = await scanRoot(root.id, { mode: "dry-run" });
  assert.equal(dry.status, "completed");
  assert.equal(dry.counters.wouldInspect, 3);
  assert.equal(dry.counters.hashed, 0);
  assert.equal((await rows(root.id)).length, 0);
});

test("roots registered concurrently cannot overlap", async () => {
  const base = join(workspace, "concurrent");
  await mkdir(join(base, "inner"), { recursive: true });
  const results = await Promise.allSettled([
    addRoot({ label: "concurrent-outer", path: base }),
    addRoot({ label: "concurrent-inner", path: join(base, "inner") }),
  ]);
  assert.equal(
    results.filter((r) => r.status === "fulfilled").length,
    1,
    JSON.stringify(results.map((r) => r.status)),
  );
});

test("a stale scan is taken over by exactly one caller, and a caller that lost its lease stops writing", async () => {
  const root = await newRoot("takeover", 0);
  for (let i = 0; i < 9; i++) await write(root.dir, `t/${i}.cbz`, cbz(100 + i));
  const crash = () =>
    scanRoot(root.id, {
      batchSize: 3,
      onBatch: () => {
        throw new Error("simulated crash");
      },
    });
  await assert.rejects(crash(), /simulated crash/);
  await new Promise((r) => setTimeout(r, 1200));
  const contenders = await Promise.allSettled([
    scanRoot(root.id, { batchSize: 3, staleAfterMs: 1000 }),
    scanRoot(root.id, { batchSize: 3, staleAfterMs: 1000 }),
  ]);
  const won = contenders.filter((r) => r.status === "fulfilled");
  assert.equal(won.length, 1, JSON.stringify(contenders));
  assert.ok(
    contenders.some(
      (r) => r.status === "rejected" && r.reason instanceof ScanInProgressError,
    ),
  );
  const winner = (won[0] as PromiseFulfilledResult<ScanResult>).value;
  assert.equal(winner.resumed, true);
  assert.equal(winner.counters.hashed, 9);

  // Fencing: another caller takes the lease while this scan runs; its next write fails and nothing more is written.
  const fenced = await newRoot("fenced", 0);
  for (let i = 0; i < 9; i++)
    await write(fenced.dir, `f/${i}.cbz`, cbz(120 + i));
  await assert.rejects(
    scanRoot(fenced.id, {
      batchSize: 3,
      onBatch: async ({ scanId }) => {
        await pool.query("UPDATE scan_jobs SET lease = $2 WHERE id = $1", [
          scanId,
          randomUUID(),
        ]);
      },
    }),
    ScanLeaseLostError,
  );
  assert.equal((await rows(fenced.id)).length, 3, "only the first batch");
  await pool.query(
    "UPDATE scan_jobs SET status = 'failed', completed_at = now() WHERE root_id = $1 AND status = 'running'",
    [fenced.id],
  );
});

test("the heartbeat is renewed while a slow batch is still being read", async () => {
  const root = await newRoot("heartbeat", 0);
  for (let i = 0; i < 3; i++) await write(root.dir, `${i}.cbz`, cbz(140 + i));
  const beats = new Set<number>();
  let committed = false;
  const watcher = setInterval(async () => {
    const job = (
      await pool.query(
        "SELECT heartbeat_at FROM scan_jobs WHERE root_id = $1 AND status = 'running'",
        [root.id],
      )
    ).rows[0];
    if (job && !committed) beats.add(job.heartbeat_at.getTime());
  }, 100);
  try {
    // Each file is about 1 KiB; at 1 KiB/s the single batch takes a few seconds to read.
    await scanRoot(root.id, {
      batchSize: 10,
      concurrency: 1,
      hashBytesPerSecond: 1024,
      heartbeatMs: 200,
      onBatch: () => {
        committed = true;
      },
    });
  } finally {
    clearInterval(watcher);
  }
  assert.ok(beats.size >= 3, `heartbeats seen before the batch: ${beats.size}`);
});

test("a resumed scan on a replaced root (an empty mount point) starts over and marks nothing missing", async () => {
  const root = await newRoot("remount", 0);
  for (let i = 0; i < 9; i++) await write(root.dir, `r/${i}.cbz`, cbz(150 + i));
  await assert.rejects(
    scanRoot(root.id, {
      batchSize: 3,
      onBatch: () => {
        throw new Error("simulated crash");
      },
    }),
    /simulated crash/,
  );
  const parked = join(workspace, "remount-parked");
  await rename(root.dir, parked);
  await mkdir(root.dir);
  const resumed = await scanRoot(root.id, { batchSize: 3, staleAfterMs: 0 });
  assert.equal(resumed.resumed, false, "a different root is not resumed");
  assert.equal(resumed.status, "root-unavailable", resumed.message);
  const statuses = (
    await pool.query(
      "SELECT status, error FROM scan_jobs WHERE root_id = $1 ORDER BY started_at",
      [root.id],
    )
  ).rows;
  assert.deepEqual(
    statuses.map((s) => s.status),
    ["failed", "root-unavailable"],
  );
  assert.match(statuses[0].error, /replaced or remounted/);
  const indexed = await rows(root.id);
  assert.equal(indexed.length, 3);
  assert.ok(indexed.every((r) => !r.unseen_since && !r.missing_since));

  await rm(root.dir, { recursive: true });
  await rename(parked, root.dir);
  const restored = await scanRoot(root.id, { batchSize: 3 });
  assert.equal(restored.status, "completed", restored.message);
  assert.equal(restored.counters.missing + restored.counters.unseen, 0);
  assert.equal((await rows(root.id)).length, 9);
});

test("additions do not dilute the mass-disappearance guard on this or later scans", async () => {
  const root = await newRoot("dilute", 0);
  for (let i = 0; i < 10; i++)
    await write(root.dir, `old/${i}.cbz`, cbz(170 + i));
  await scanRoot(root.id);
  for (let i = 0; i < 6; i++) await unlink(join(root.dir, "old", `${i}.cbz`));
  for (let i = 0; i < 10; i++)
    await write(root.dir, `new/${i}.cbz`, cbz(190 + i));
  const result = await scanRoot(root.id);
  assert.equal(result.counters.missingHeld, 6, result.message);
  assert.equal(result.counters.missing, 0);
  // Held: the new files are indexed but stay unreconciled until an accepted scan decides what they are.
  assert.equal(result.counters.added, 0);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM library_files WHERE root_id = $1 AND NOT reconciled",
        [root.id],
      )
    ).rows[0].n,
    10,
  );

  // 6 of 20 indexed paths are absent, but that is still 6 of the 10 accepted paths.
  for (const mode of ["incremental", "full"] as const) {
    const held = await scanRoot(root.id, { mode });
    assert.equal(held.status, "completed");
    assert.equal(held.counters.missingHeld, 6, held.message);
    assert.match(held.message ?? "", /6 of 10 reconciled/);
    // A full scan records reinspection of each file it reads, even during a hold.
    const kinds = (await events(held.scanId)).map((event) => event.kind);
    assert.deepEqual(kinds, mode === "full" ? Array(14).fill("changed") : []);
    assert.ok(
      (await rows(root.id)).every((r) => !r.unseen_since && !r.missing_since),
    );
  }
  const accepted = await scanRoot(root.id, { allowMassMissing: true });
  assert.equal(accepted.counters.missing, 6);
  assert.equal(accepted.counters.added, 10);
  assert.deepEqual(await events((await scanRoot(root.id)).scanId), []);
});

test("mass disappearance still protects files from an interrupted first scan", async () => {
  const root = await newRoot("partial-mass", 0);
  for (let i = 0; i < 4; i++) await write(root.dir, `${i}.cbz`, cbz(220 + i));
  await assert.rejects(
    scanRoot(root.id, {
      batchSize: 3,
      onBatch: () => {
        throw new Error("simulated crash");
      },
    }),
    /simulated crash/,
  );
  await unlink(join(root.dir, "0.cbz"));
  await unlink(join(root.dir, "1.cbz"));
  const held = await scanRoot(root.id, { mode: "full", staleAfterMs: 0 });
  assert.equal(held.counters.missingHeld, 2, held.message);
  assert.equal(held.counters.unseen + held.counters.missing, 0);
  assert.equal(held.counters.added, 0);
  const repeated = await scanRoot(root.id);
  assert.equal(repeated.counters.missingHeld, 2, repeated.message);
  assert.equal(repeated.counters.missing, 0);
  assert.deepEqual(await events(repeated.scanId), []);
});

test("a held mass disappearance applies no move; the accepted rescan records it once", async () => {
  const root = await newRoot("held-move", 0);
  for (let i = 0; i < 10; i++)
    await write(root.dir, `h/${i}.cbz`, cbz(250 + i));
  await scanRoot(root.id);
  const before = await rows(root.id);
  await rename(join(root.dir, "h", "0.cbz"), join(root.dir, "renamed.cbz"));
  for (let i = 1; i < 7; i++) await unlink(join(root.dir, "h", `${i}.cbz`));

  const held = await scanRoot(root.id);
  assert.equal(held.counters.missingHeld, 7, held.message);
  assert.equal(held.counters.moved, 0);
  assert.equal(held.counters.unseen + held.counters.missing, 0);
  assert.deepEqual(
    (await events(held.scanId)).map((e) => e.kind),
    [],
    "a held scan records no moved, added, unseen or missing event",
  );
  const original = before.find((r) => r.relative_path === "h/0.cbz");
  assert.ok(
    (await rows(root.id)).some(
      (r) => r.id === original.id && r.relative_path === "h/0.cbz",
    ),
    "the old row keeps its path while held",
  );

  const accepted = await scanRoot(root.id, { allowMassMissing: true });
  assert.equal(accepted.counters.moved, 1);
  assert.equal(accepted.counters.added, 0);
  assert.equal(accepted.counters.missing, 6);
  const after = await rows(root.id);
  assert.equal(
    after.find((r) => r.relative_path === "renamed.cbz").id,
    original.id,
  );
  const again = await scanRoot(root.id);
  assert.equal(again.counters.moved + again.counters.added, 0);
  assert.deepEqual(await events(again.scanId), []);
});

test("a dry run predicts the unseen files a real scan finds, honouring unreadable and already-missing files", async (t) => {
  if (process.getuid?.() === 0 || process.platform === "win32") {
    t.skip("permissions cannot be withdrawn here");
    return;
  }
  const root = await newRoot("predict", 0);
  for (let i = 0; i < 4; i++) await write(root.dir, `m/${i}.cbz`, cbz(210 + i));
  await write(root.dir, "locked/k.cbz", cbz(215));
  await scanRoot(root.id);
  await unlink(join(root.dir, "m", "0.cbz"));
  assert.equal((await scanRoot(root.id)).counters.missing, 1);
  await unlink(join(root.dir, "m", "1.cbz"));
  await chmod(join(root.dir, "locked"), 0o000);
  try {
    const dry = await scanRoot(root.id, { mode: "dry-run" });
    assert.equal(dry.counters.wouldBeUnseen, 1);
    const real = await scanRoot(root.id);
    assert.equal(real.counters.unseen, 1);
  } finally {
    await chmod(join(root.dir, "locked"), 0o755);
  }
});

test("a move found by a scan that did not complete is still reconciled by the next one", async () => {
  const root = await newRoot("stranded", 0);
  await write(root.dir, "z/vol.cbz", cbz(230));
  await write(root.dir, "z/other.cbz", cbz(231));
  await scanRoot(root.id);
  const original = (await rows(root.id)).find(
    (r) => r.relative_path === "z/vol.cbz",
  );
  await rename(join(root.dir, "z", "vol.cbz"), join(root.dir, "a-vol.cbz"));
  // The first batch indexes the new path, then the scan dies; a full scan later supersedes it.
  await assert.rejects(
    scanRoot(root.id, {
      batchSize: 1,
      onBatch: () => {
        throw new Error("simulated crash");
      },
    }),
    /simulated crash/,
  );
  const next = await scanRoot(root.id, { mode: "full", staleAfterMs: 0 });
  assert.equal(next.status, "completed", next.message);
  assert.equal(next.counters.moved, 1);
  const after = await rows(root.id);
  assert.equal(after.length, 2);
  assert.equal(
    after.find((r) => r.relative_path === "a-vol.cbz").id,
    original.id,
  );
});

test("when unreadable paths overflow, no row is moved, unseen or missing", async (t) => {
  if (process.getuid?.() === 0 || process.platform === "win32") {
    t.skip("permissions cannot be withdrawn here");
    return;
  }
  const root = await newRoot("overflow", 0);
  const bytes = cbz(240);
  await write(root.dir, "locked/k.cbz", bytes);
  await write(root.dir, "plain/p.cbz", cbz(241));
  await scanRoot(root.id);
  await chmod(join(root.dir, "locked"), 0o000);
  try {
    await write(root.dir, "copy/k-copy.cbz", bytes);
    const result = await scanRoot(root.id, { maxSkipped: 0 });
    assert.equal(result.counters.moved, 0);
    assert.equal(result.counters.unseen + result.counters.missing, 0);
    assert.match(result.message ?? "", /could not be read/);
    const paths = (await rows(root.id)).map((r) => r.relative_path);
    assert.deepEqual(paths, ["copy/k-copy.cbz", "locked/k.cbz", "plain/p.cbz"]);
  } finally {
    await chmod(join(root.dir, "locked"), 0o755);
  }
});

test("an overflow holds the scan even when nothing newly disappeared: an already-missing row is not moved", async (t) => {
  if (process.getuid?.() === 0 || process.platform === "win32") {
    t.skip("permissions cannot be withdrawn here");
    return;
  }
  const root = await newRoot("overflow-missing", 0);
  const bytes = cbz(250);
  await write(root.dir, "gone.cbz", bytes);
  // Unreadable but holds no CBZ file, so nothing previously present can be absent because of it.
  await mkdir(join(root.dir, "locked"));
  await write(root.dir, "plain/p.cbz", cbz(252));
  await write(root.dir, "plain/q.cbz", cbz(253));
  await scanRoot(root.id);
  const away = join(workspace, "overflow-missing-gone.cbz");
  await rename(join(root.dir, "gone.cbz"), away);
  const lost = await scanRoot(root.id);
  assert.equal(lost.counters.missing, 1, lost.message);
  const missingRow = (await rows(root.id)).find(
    (r) => r.relative_path === "gone.cbz",
  );
  assert.ok(missingRow.missing_since);

  await chmod(join(root.dir, "locked"), 0o000);
  try {
    // The same content returns at a new path while the walk is incomplete. Every previously present row is seen,
    // so nothing is newly absent; the overflow alone must hold the scan.
    await write(root.dir, "back/gone.cbz", bytes);
    const result = await scanRoot(root.id, { maxSkipped: 0 });
    assert.equal(result.status, "completed");
    assert.match(result.message ?? "", /could not be read/);
    assert.equal(
      result.counters.missingHeld,
      0,
      "no previously present row is absent",
    );
    assert.equal(result.counters.moved, 0);
    assert.equal(result.counters.added, 0);
    const after = await rows(root.id);
    const old = after.find((r) => r.id === missingRow.id);
    assert.equal(
      old.relative_path,
      "gone.cbz",
      "the missing row keeps its path",
    );
    assert.ok(old.missing_since, "and stays missing");
    assert.ok(after.some((r) => r.relative_path === "back/gone.cbz"));
    assert.equal(
      (await events(result.scanId)).filter((e) => e.kind === "moved").length,
      0,
    );
  } finally {
    await chmod(join(root.dir, "locked"), 0o755);
  }
  // Once the walk completes, the move is recorded against the surviving row.
  const accepted = await scanRoot(root.id);
  assert.equal(accepted.counters.moved, 1, accepted.message);
  const moved = (await rows(root.id)).find((r) => r.id === missingRow.id);
  assert.equal(moved.relative_path, "back/gone.cbz");
  assert.equal(moved.missing_since, null);
});

// Here, not in the unit tests: the unit stage runs on Windows, and the handle listing exists only on Linux.
test("an ancestor swapped between a directory's check and its listing cannot redirect the listing", async () => {
  assert.ok(
    await canListByHandle(),
    "the scanner container must list directories through their handles",
  );
  const outside = join(workspace, "swap-outside");
  const root = join(workspace, "swap-root");
  await write(outside, "a/b/evil.cbz", cbz(260));
  await write(root, "a/b/x.cbz", cbz(261));
  // "a/b" has been verified; its ancestor points outside the root only while the listing runs.
  const events: { kind: string; path: string }[] = [];
  for await (const event of walkLibrary(root, {
    beforeList: async (path) => {
      if (path !== "a/b") return;
      await rename(join(root, "a"), join(root, "a-moved-away"));
      await symlink(join(outside, "a"), join(root, "a"), "dir");
    },
    afterList: async (path) => {
      if (path !== "a/b") return;
      await unlink(join(root, "a"));
      await rename(join(root, "a-moved-away"), join(root, "a"));
    },
  }))
    events.push({
      kind: event.kind,
      path: "relativePath" in event ? event.relativePath : event.parent,
    });
  assert.ok(
    !JSON.stringify(events).includes("evil"),
    `nothing outside the root was listed: ${JSON.stringify(events)}`,
  );
  assert.deepEqual(
    events.flatMap((e) => (e.kind === "file" ? [e.path] : [])),
    ["a/b/x.cbz"],
  );
});

test("a root replaced after the scanner verified it is never listed or indexed", async () => {
  const root = await newRoot("verified-root", 0);
  await write(root.dir, "kept.cbz", cbz(270));
  await scanRoot(root.id);
  const impostor = join(workspace, "verified-root-impostor");
  await write(impostor, "intruder.cbz", cbz(271));
  const result = await scanRoot(root.id, {
    // The scanner has verified the root; the same path now names another directory before the walk lists it.
    beforeWalk: async () => {
      await rename(root.dir, root.dir + "-original");
      await rename(impostor, root.dir);
    },
  });
  assert.equal(result.status, "root-unavailable", result.message);
  assert.equal(result.counters.seen, 0);
  assert.deepEqual(
    (await rows(root.id)).map((r) => r.relative_path),
    ["kept.cbz"],
    "nothing from the replacement was indexed",
  );
  assert.equal(
    (await rows(root.id))[0].missing_since,
    null,
    "nothing was marked missing",
  );
  assert.deepEqual(await events(result.scanId), []);
});

test("a root replaced after the first batch contributes nothing: later batches never commit its files", async () => {
  const root = await newRoot("replaced-mid-scan", 0);
  const names = ["a/1.cbz", "a/2.cbz", "b/1.cbz", "c.cbz", "d.cbz"];
  for (const [i, name] of names.entries())
    await write(root.dir, name, cbz(280 + i));
  await scanRoot(root.id);
  const before = await rows(root.id);
  // The replacement has the same paths with other content, and a file of its own in a directory not yet listed.
  const impostor = join(workspace, "replaced-mid-scan-impostor");
  for (const [i, name] of [...names, "b/intruder.cbz"].entries())
    await write(impostor, name, cbz(290 + i));
  let batches = 0;
  const result = await scanRoot(root.id, {
    batchSize: 1,
    onBatch: async () => {
      if (++batches !== 1) return;
      await rename(root.dir, root.dir + "-original");
      await rename(impostor, root.dir);
    },
  });
  assert.equal(batches, 1, "no batch is committed after the replacement");
  assert.equal(result.status, "root-unavailable", result.message);
  assert.equal(result.counters.changed + result.counters.added, 0);
  assert.deepEqual(await rows(root.id), before, "no row changed");
  assert.deepEqual(await events(result.scanId), []);
});

test("a walk reads only the verified root, even if its path names another directory for a while", async () => {
  const root = join(workspace, "anchored");
  const impostor = join(workspace, "anchored-impostor");
  for (const name of ["a/1.cbz", "b/1.cbz"]) await write(root, name, cbz(300));
  for (const name of ["a/1.cbz", "b/1.cbz", "b/intruder.cbz"])
    await write(impostor, name, cbz(301));
  const swap = async () => {
    await rename(root, root + "-original");
    await rename(impostor, root);
  };
  const restore = async () => {
    await rename(root, impostor);
    await rename(root + "-original", root);
  };

  // Swapped exactly while "b" is listed, then restored: no check by path before or after the listing can see it.
  const verified = await openRoot(root);
  try {
    const found: string[] = [];
    for await (const event of walkLibrary(root, {
      expectedRoot: verified,
      beforeList: async (path) => (path === "b" ? swap() : undefined),
      afterList: async (path) => (path === "b" ? restore() : undefined),
    }))
      if (event.kind === "file") found.push(event.relativePath);
    assert.deepEqual(found, ["a/1.cbz", "b/1.cbz"]);

    // Left in place between two entries: the walk stops instead of reporting anything more.
    const walk = walkLibrary(root, { expectedRoot: verified });
    const first = await walk.next();
    assert.ok(first.value?.kind === "file");
    await swap();
    await assert.rejects(walk.next(), RootUnavailableError);
    await restore();
    // The walk leaves the caller's handle open.
    assert.ok((await verified.handle.stat()).isDirectory());
  } finally {
    await verified.handle.close();
  }
});

test("a walk closes every directory it opened, also when it is abandoned or fails", async () => {
  const root = join(workspace, "descriptors");
  for (let i = 0; i < 5; i++)
    await write(root, `a/b${i}/c/d/${i}.cbz`, cbz(310 + i));
  const open = async () => {
    const targets = await Promise.all(
      (await readdir("/proc/self/fd")).map((fd) =>
        readlink("/proc/self/fd/" + fd).catch(() => ""),
      ),
    );
    return targets.filter((t) => t.startsWith(root)).length;
  };
  let most = 0;
  for await (const event of walkLibrary(root)) {
    assert.equal(event.kind, "file");
    most = Math.max(most, await open());
  }
  assert.ok(most > 0 && most <= 6, `one handle per level, saw ${most}`);
  assert.equal(await open(), 0, "after a complete walk");
  for await (const event of walkLibrary(root)) {
    assert.equal(event.kind, "file");
    break;
  }
  assert.equal(await open(), 0, "after an abandoned walk");
  const walk = walkLibrary(root);
  await walk.next();
  await rename(root, root + "-away");
  await assert.rejects(async () => {
    for await (const event of walk) assert.ok(event);
  }, RootUnavailableError);
  await rename(root + "-away", root);
  assert.equal(await open(), 0, "after a failed walk");
});

/**
 * Writes a CBZ file into a directory whose own path still fits in PATH_MAX (4,096 bytes) while the file's does not.
 * The walk lists it through directory handles, but reading it fails with a real I/O error (ENAMETOOLONG) when its real
 * path is resolved for the containment check: one file failing after the walk reported it.
 */
async function writeBeyondPathMax(root: string, bytes: Uint8Array) {
  const fileName = "x".repeat(200) + ".cbz";
  // The file's real path is 4,100 bytes; the path the scanner opens it by, relative to the root's handle, is shorter.
  const directoryLength = 4100 - 1 - fileName.length;
  let directory = root;
  while (directoryLength - directory.length > 250)
    directory = join(directory, "d".repeat(200));
  directory = join(
    directory,
    "e".repeat(directoryLength - directory.length - 1),
  );
  await mkdir(directory, { recursive: true });
  const handle = await open(directory, "r");
  try {
    await writeFile(`/proc/self/fd/${handle.fd}/${fileName}`, bytes);
  } finally {
    await handle.close();
  }
}

test("a failing read ends the scan only after the reads in flight have stopped and closed their files", async (t) => {
  const root = await newRoot("failing-read", 0);
  // rm -rf deletes by descriptor, so it can remove a path longer than PATH_MAX; fs.rm cannot.
  t.after(() => execFileSync("rm", ["-rf", root.dir]));
  // At 64 KiB/s the 512 KiB a-slow.cbz takes 8 s to hash. It sorts first, so it is being read when the second file
  // fails.
  await write(
    root.dir,
    "a-slow.cbz",
    cbz(330, [
      { name: "pad.bin", data: Buffer.alloc(512 * 1024, 7), method: 0 },
    ]),
  );
  await writeBeyondPathMax(root.dir, cbz(331));
  const openUnderRoot = async () =>
    (
      await Promise.all(
        (await readdir("/proc/self/fd")).map((fd) =>
          readlink("/proc/self/fd/" + fd).catch(() => ""),
        ),
      )
    ).filter((target) => target.startsWith(root.dir)).length;

  const started = Date.now();
  const result = await scanRoot(root.id, {
    concurrency: 2,
    hashBytesPerSecond: 64 * 1024,
  });
  const elapsed = Date.now() - started;
  assert.equal(await openUnderRoot(), 0, "no read outlives the scan");
  assert.equal(result.status, "failed", result.message);
  assert.match(
    result.message ?? "",
    /cannot read 'd+\/.*\.cbz' \(ENAMETOOLONG/,
  );
  assert.ok(elapsed < 4000, `the slow read stopped early, ${elapsed} ms`);
  assert.deepEqual(await rows(root.id), [], "nothing from the failed batch");
});

test("a move of a file an interrupted first scan indexed is settled: the next scan records nothing", async () => {
  const root = await newRoot("unreconciled-move", 0);
  for (let i = 0; i < 4; i++) await write(root.dir, `v${i}.cbz`, cbz(320 + i));
  await assert.rejects(
    scanRoot(root.id, {
      batchSize: 3,
      onBatch: () => {
        throw new Error("simulated crash");
      },
    }),
    /simulated crash/,
  );
  const original = (await rows(root.id)).find(
    (r) => r.relative_path === "v0.cbz",
  );
  await rename(join(root.dir, "v0.cbz"), join(root.dir, "renamed.cbz"));
  const moved = await scanRoot(root.id, { mode: "full", staleAfterMs: 0 });
  assert.equal(moved.status, "completed", moved.message);
  assert.equal(moved.counters.moved, 1);
  assert.equal(
    (await rows(root.id)).find((r) => r.relative_path === "renamed.cbz").id,
    original.id,
  );
  const again = await scanRoot(root.id);
  assert.equal(again.counters.unchanged, 4);
  assert.equal(again.counters.added + again.counters.moved, 0);
  assert.deepEqual(await events(again.scanId), []);
});

const benchmarkFiles = Number(process.env.LIBRARY_BENCH_FILES ?? 100_000);
/** Most heap, after garbage collection, the scanner may use at any tenth of the benchmark. */
const HEAP_CEILING_MIB = 32;
test(
  `benchmark: ${benchmarkFiles.toLocaleString("en")} synthetic files scan without unbounded memory growth`,
  { timeout: 20 * 60_000 },
  async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    const root = await newRoot("benchmark");
    const started = Date.now();
    let written = 0;
    const perDirectory = 100;
    const writeOne = async (i: number) => {
      const bytes = buildZip([
        { name: "001.png", data: makePng(i % 251), method: 0 },
        { name: "id.txt", data: Buffer.from(String(i)), method: 0 },
      ]);
      await write(
        root.dir,
        `series ${String(Math.floor(i / perDirectory)).padStart(4, "0")}/volume ${i % perDirectory}.cbz`,
        bytes,
      );
    };
    await Promise.all(
      Array.from({ length: 32 }, async () => {
        while (written < benchmarkFiles) await writeOne(written++);
      }),
    );
    const generationMs = Date.now() - started;

    const heap: { files: number; heapMiB: number }[] = [];
    let peakRssMiB = 0;
    const sample = setInterval(() => {
      peakRssMiB = Math.max(peakRssMiB, process.memoryUsage().rss / 2 ** 20);
    }, 200);
    let processed = 0;
    const firstStarted = Date.now();
    const first = await scanRoot(root.id, {
      onBatch: () => {
        processed += 250;
        if (processed % (benchmarkFiles / 10) < 250) {
          gc();
          heap.push({
            files: processed,
            heapMiB: process.memoryUsage().heapUsed / 2 ** 20,
          });
        }
      },
    });
    const firstMs = Date.now() - firstStarted;
    const rescanStarted = Date.now();
    const rescan = await scanRoot(root.id);
    const rescanMs = Date.now() - rescanStarted;
    clearInterval(sample);

    assert.equal(first.status, "completed", first.message);
    assert.equal(first.counters.added, benchmarkFiles);
    assert.equal(rescan.counters.unchanged, benchmarkFiles);
    assert.equal(rescan.counters.hashed, 0);
    const growth = heap.at(-1)!.heapMiB - heap[0].heapMiB;
    console.log(
      JSON.stringify({
        benchmark: "library-scan",
        files: benchmarkFiles,
        node: process.version,
        platform: `${process.platform} ${process.arch}`,
        generationSeconds: generationMs / 1000,
        firstScanSeconds: firstMs / 1000,
        firstScanFilesPerSecond: Math.round(benchmarkFiles / (firstMs / 1000)),
        incrementalRescanSeconds: rescanMs / 1000,
        heapAfterGcMiB: heap.map((h) => [h.files, Math.round(h.heapMiB)]),
        heapGrowthMiB: Math.round(growth),
        peakRssMiB: Math.round(peakRssMiB),
      }),
    );
    assert.ok(
      growth < 64,
      `heap grew ${growth.toFixed(1)} MiB between the first and last tenth of the scan`,
    );
    // A fixed ceiling as well, so a change that raises memory use evenly (no growth, higher level) also fails.
    // The heap after GC was 13 MiB at every tenth when the ceiling was set (5 December 2026).
    const peakHeap = Math.max(...heap.map((h) => h.heapMiB));
    assert.ok(
      peakHeap < HEAP_CEILING_MIB,
      `heap after GC reached ${peakHeap.toFixed(1)} MiB (ceiling ${HEAP_CEILING_MIB} MiB)`,
    );
  },
);
