import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  writeFile,
  rm,
  rename,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { buildZip, comicInfo, makePng, pages } from "./support/zip-builder";
import { inspectCbz } from "../packages/comicinfo/index";
import type { ImportView } from "../packages/importer/service";
import type { Collision } from "../packages/importer/journal";

const url = new URL(process.env.DATABASE_URL!);
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const schema = "verify_imports_" + randomUUID().replaceAll("-", "");
await admin.query("CREATE SCHEMA " + schema);
url.searchParams.set("options", "-c search_path=" + schema);
process.env.DATABASE_URL = url.href;
for (let i = 0; i < 2; i++)
  execFileSync(process.execPath, ["--import", "tsx", "packages/db/migrate.ts"]);
const { pool } = await import("../packages/db/index");
const { ingest } = await import("../packages/db/catalog");
const { addRoot } = await import("../packages/library/roots");
const { scanRoot } = await import("../packages/library/scan");
const { storedMatch, selectRelease, matchAndStore } =
  await import("../packages/matching/service");
const {
  getImport,
  observeInbox,
  previewImport,
  actOnImport,
  recoverImports,
  approveBatch,
} = await import("../packages/importer/service");
const { processImport } = await import("../packages/importer/execution");
const tmp = await mkdtemp(join(tmpdir(), "manga009-"));
const inbox = join(tmp, "inbox"),
  output = join(tmp, "out"),
  quarantine = join(tmp, "quarantine");
for (const dir of [inbox, output, quarantine]) await mkdir(dir);
Object.assign(process.env, {
  IMPORT_STABLE_MS: "0",
  IMPORT_STABLE_SCANS: "2",
  IMPORT_OUTPUT_ROOT: output,
  IMPORT_QUARANTINE_ROOT: quarantine,
  IMPORT_NAME_TEMPLATE: "{title}.cbz",
  IMPORT_AUTO_APPROVE: "true",
});
delete process.env.IMPORT_WRITE_ENABLED;
const root = await addRoot({ label: "inbox", path: inbox, kind: "inbox" });
test.after(async () => {
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
  await rm(tmp, { recursive: true, force: true });
});
const archive = (seed: number) =>
  buildZip([
    ...pages(2).map((p, i) => ({ ...p, data: makePng(seed * 5 + i) })),
    comicInfo("<ComicInfo><Writer>Original Author</Writer></ComicInfo>"),
  ]);
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function scan() {
  const s = await scanRoot(root.id);
  assert.equal(s.status, "completed");
  await observeInbox(root.id, s.scanId);
  return s.scanId;
}
async function load(name: string) {
  const result = await pool.query(
    "SELECT id FROM import_jobs WHERE relative_path=$1 ORDER BY created_at DESC LIMIT 1",
    [name],
  );
  return getImport(result.rows[0].id);
}
async function fixture(n: number, seed = n) {
  const series = "Harbor " + n;
  const title = series + " Vol. 1";
  const release = await ingest(
    "seven-seas",
    "1",
    {
      seriesId: "harbor-" + n,
      productId: "harbor-" + n + "-1",
      title,
      series,
      publisher: "Test Press",
      format: "print",
      edition: "Publisher edition",
      number: "1",
      language: "en",
      market: "US",
      isbn: null,
      date: "2026-05-01",
      precision: "month",
      dateKind: "publication",
      status: "released",
      sourceUrl: "https://publisher.example/" + n,
      coverUrl: null,
      description: null,
    },
    "2026-10-02T00:00:00.000Z",
  );
  const name = title + ".cbz";
  const bytes = archive(seed);
  await writeFile(join(inbox, name), bytes);
  const scanId = await scan();
  const j = await load(name);
  assert.equal(j.state, "STABILIZING");
  await observeInbox(root.id, scanId);
  assert.equal((await getImport(j.id)).revision, j.revision);
  await scan();
  const open = await getImport(j.id);
  assert.equal(open.state, "NEEDS_REVIEW", JSON.stringify(open));
  const match = await storedMatch(j.fileId);
  assert.equal(match.decision, "NEEDS_REVIEW");
  assert.ok(match.candidates.some((x) => x.releaseId === release));
  await selectRelease(j.fileId, release, match.revision, randomUUID());
  return {
    name,
    bytes,
    release,
    open,
    final: join(output, name),
    original: join(inbox, name),
  };
}
const preview = (job: ImportView, collision: Collision = "review") =>
  previewImport(job.id, { revision: job.revision, collision });
const approve = (job: ImportView, key = randomUUID() as string) =>
  actOnImport(job.id, "approve", {
    revision: job.revision,
    idempotencyKey: key,
    confirm: true,
  });
const states = async (id: string) =>
  (
    await pool.query(
      "SELECT after_json->>'state' AS state FROM audit_events WHERE entity_type='import_job' AND entity_id=$1 ORDER BY id",
      [id],
    )
  ).rows.map((r) => r.state);
const enabled = () => {
  process.env.IMPORT_WRITE_ENABLED = "true";
};

test("dry-run preview preserves the source, approval binds revision, key and metadata, and one verified output survives repeated scans", async () => {
  const f = await fixture(1);
  const p = await preview(f.open);
  assert.equal(p.manifest.destination, f.name);
  assert.ok(JSON.stringify(p.manifest.changes).includes("Harbor 1"));
  assert.deepEqual(await readdir(output), []);
  await assert.rejects(approve(p), { code: "dry_run" });
  enabled();
  await assert.rejects(approve(f.open), { code: "stale_revision" });
  const key = randomUUID();
  const a = await Promise.all([approve(p, key), approve(p, key)]);
  assert.equal(a[0].state, "STAGING");
  assert.deepEqual(a[0], a[1]);
  await assert.rejects(
    actOnImport(p.id, "cancel", {
      revision: a[0].revision,
      idempotencyKey: key,
    }),
    { code: "idempotency_key_reused" },
  );
  await Promise.all([recoverImports(), recoverImports()]);
  const done = await getImport(p.id);
  assert.equal(done.state, "IMPORTED", JSON.stringify(done));
  assert.deepEqual(await readdir(output), [f.name]);
  assert.deepEqual(await readFile(f.original), f.bytes);
  assert.equal(done.manifest.outputSha256, sha(await readFile(f.final)));
  const before = await inspectCbz(f.original, { verifyContents: true });
  const after = await inspectCbz(f.final, { verifyContents: true });
  assert.ok(after.valid && after.contentsVerified);
  assert.deepEqual(after.pages, before.pages);
  assert.partialDeepStrictEqual(after.comicInfo.document?.fields, {
    Series: "Harbor 1",
    Number: "1",
    Title: "Harbor 1 Vol. 1",
    Writer: "Original Author",
    Year: 2026,
    Month: 5,
  });
  assert.equal(after.comicInfo.document?.fields.Day, undefined);
  assert.deepEqual(
    [...new Set(await states(p.id))],
    [
      "DISCOVERED",
      "STABILIZING",
      "VALIDATING",
      "EXTRACTING",
      "MATCHING",
      "NEEDS_REVIEW",
      "STAGING",
      "WRITING_METADATA",
      "VERIFYING",
      "COMMITTING",
      "IMPORTED",
    ],
  );
  await scan();
  assert.equal((await load(f.name)).id, p.id);
  assert.equal((await approve(p, key)).state, "IMPORTED");
  assert.equal(
    (await pool.query("SELECT count(*) FROM manual_tracking")).rows[0].count,
    "0",
  );
});

test("an occupied name needs review, keep-both preserves foreign bytes, and an identical replay can be skipped", async () => {
  enabled();
  const f = await fixture(2);
  await writeFile(f.final, "pre-existing");
  const blocked = await preview(f.open);
  assert.equal(blocked.manifest.blocked, "destination_exists");
  await assert.rejects(approve(blocked), { code: "collision_unresolved" });
  const other = await preview(blocked, "skip-identical");
  assert.equal(other.manifest.blocked, "different_destination");
  const distinct = await preview(other, "keep-both");
  assert.notEqual(distinct.manifest.destination, f.name);
  await approve(distinct);
  await recoverImports();
  assert.equal((await getImport(distinct.id)).state, "IMPORTED");
  assert.equal(await readFile(f.final, "utf8"), "pre-existing");
  assert.deepEqual(await readFile(f.original), f.bytes);
  const copy = "another/Harbor 1 Vol. 1.cbz";
  await mkdir(join(inbox, "another"));
  await writeFile(join(inbox, copy), archive(1));
  await scan();
  await scan();
  const j = await load(copy);
  const m = await storedMatch(j.fileId);
  const target = (await load("Harbor 1 Vol. 1.cbz")).releaseId!;
  await selectRelease(j.fileId, target, m.revision, randomUUID());
  const skip = await preview(j, "skip-identical");
  assert.equal(skip.manifest.skip, true);
  const files = await readdir(output);
  await approve(skip);
  await recoverImports();
  assert.equal((await getImport(skip.id)).state, "IMPORTED");
  assert.deepEqual(await readdir(output), files);
});

test("preview cannot be redirected or approved after the match or source changes", async () => {
  enabled();
  const f = await fixture(3);
  process.env.IMPORT_NAME_TEMPLATE = "../escape.cbz";
  await assert.rejects(preview(f.open), { code: "invalid_destination_name" });
  process.env.IMPORT_NAME_TEMPLATE = "{title}.cbz";
  process.env.IMPORT_OUTPUT_ROOT = inbox;
  await assert.rejects(preview(f.open), { code: "overlapping_roots" });
  process.env.IMPORT_OUTPUT_ROOT = output;
  const p = await preview(f.open);
  await matchAndStore(p.fileId);
  await assert.rejects(approve(p), { code: "stale_preview" });
  const current = await preview(p);
  await writeFile(f.original, archive(31));
  await assert.rejects(approve(current), { code: "unsafe_or_changed_file" });
  assert.ok(!(await readdir(output)).includes(f.name));
});

test("cancellation between approval and the worker leaves no file and a failed batch rolls back all approvals", async () => {
  enabled();
  const a = await fixture(4),
    b = await fixture(5);
  // The second, similar series expanded the first file's candidate list.
  await assert.rejects(preview(a.open), { code: "stale_evidence" });
  await matchAndStore(a.open.fileId);
  const pa = await preview(a.open),
    pb = await preview(b.open);
  const items = [pa, pb].map(({ id, revision }) => ({ id, revision }));
  await assert.rejects(
    approveBatch([items[0], { ...items[1], revision: 1 }], 2, randomUUID()),
    { code: "stale_revision" },
  );
  assert.equal((await getImport(pa.id)).state, "NEEDS_REVIEW");
  const approved = await approveBatch(items, 2, randomUUID());
  for (const j of approved)
    await actOnImport(j.id, "cancel", {
      revision: j.revision,
      idempotencyKey: randomUUID(),
    });
  await recoverImports();
  for (const f of [a, b]) {
    assert.equal((await getImport(f.open.id)).state, "CANCELLED");
    assert.ok(!(await readdir(output)).includes(f.name));
  }
});

test("ENOSPC during transfer is recoverable and no partially written output appears", async () => {
  enabled();
  const f = await fixture(6);
  const p = await approve(await preview(f.open));
  await processImport(p.id, {
    onChunk: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  });
  const failed = await getImport(p.id);
  assert.equal(failed.state, "FAILED_RETRYABLE");
  assert.equal(failed.errorCode, "ENOSPC");
  assert.deepEqual(await readFile(f.original), f.bytes);
  assert.ok(!(await readdir(output)).includes(f.name));
  await processImport(p.id);
  assert.equal((await getImport(p.id)).state, "IMPORTED");
});

test("a read-only target and an unavailable mount stop publication and recover on restoration", async () => {
  enabled();
  for (const [n, mode] of [
    [7, "readonly"],
    [8, "offline"],
  ] as const) {
    const f = await fixture(n);
    const p = await approve(await preview(f.open));
    if (mode === "readonly") await chmod(output, 0o500);
    else await rename(output, output + "-away");
    try {
      await processImport(p.id);
      const failed = await getImport(p.id);
      assert.equal(failed.state, "FAILED_RETRYABLE", JSON.stringify(failed));
      assert.deepEqual(await readFile(f.original), f.bytes);
    } finally {
      if (mode === "readonly") await chmod(output, 0o700);
      else await rename(output + "-away", output);
    }
    assert.ok(!(await readdir(output)).includes(f.name));
    await processImport(p.id);
    assert.equal((await getImport(p.id)).state, "IMPORTED");
  }
});

test("real worker termination just after publication reconciles a single output on restart", async () => {
  enabled();
  const f = await fixture(9);
  const key = randomUUID(),
    p = await preview(f.open);
  await approve(p, key);
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "import {processImport} from './packages/importer/execution.ts'; await processImport('" +
        p.id +
        "',{afterPublish:async()=>process.kill(process.pid,'SIGKILL')});",
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(result.signal, "SIGKILL", result.stderr);
  assert.equal((await getImport(p.id)).state, "COMMITTING");
  const hash = sha(await readFile(f.final));
  await assert.rejects(
    actOnImport(p.id, "cancel", {
      revision: (await getImport(p.id)).revision,
      idempotencyKey: randomUUID(),
    }),
    { code: "already_final" },
  );
  await rename(inbox, inbox + "-offline");
  try {
    await recoverImports();
    const recovered = await getImport(p.id);
    assert.equal(recovered.state, "IMPORTED");
    assert.equal(recovered.manifest.cleanupWarning, undefined);
    assert.equal(
      (await pool.query("SELECT stage_id FROM import_jobs WHERE id=$1", [p.id]))
        .rows[0].stage_id,
      null,
    );
  } finally {
    await rename(inbox + "-offline", inbox);
  }
  await recoverImports();
  assert.equal((await approve(p, key)).state, "IMPORTED");
  assert.equal(sha(await readFile(f.final)), hash);
  assert.equal(
    (await readdir(output)).filter((x) => x.includes("Harbor 9")).length,
    1,
  );
  assert.deepEqual(await readFile(f.original), f.bytes);
});

test("invalid archives stay in place and can only be copied to the configured quarantine", async () => {
  enabled();
  const name = "Broken.cbz";
  await writeFile(join(inbox, name), "bad archive");
  await scan();
  await scan();
  const j = await load(name);
  assert.equal(j.state, "QUARANTINED", JSON.stringify(j));
  assert.equal(
    await readFile(
      join(quarantine, ".manga-quarantine-" + j.id + ".bin"),
      "utf8",
    ),
    "bad archive",
  );
  assert.equal(await readFile(join(inbox, name), "utf8"), "bad archive");
});

test("manual retry needs two fresh observations and ignores a replayed older scan", async () => {
  const f = await fixture(10);
  const waiting = await actOnImport(f.open.id, "retry", {
    revision: f.open.revision,
    idempotencyKey: randomUUID(),
  });
  assert.equal(waiting.state, "STABILIZING");
  const first = await scan();
  await observeInbox(root.id, first);
  assert.equal((await getImport(waiting.id)).state, "STABILIZING");
  await scan();
  const ready = await getImport(waiting.id);
  assert.equal(ready.state, "NEEDS_REVIEW");
  await observeInbox(root.id, first);
  assert.deepEqual(await getImport(waiting.id), ready);
});
test("a persistent outage consumes the retry budget and preserves the stage for manual recovery", async () => {
  const f = await fixture(11);
  const p = await approve(await preview(f.open));
  await processImport(p.id, {
    onChunk: async () => {
      throw Object.assign(new Error("test"), { code: "EIO" });
    },
  });
  await rename(output, output + "-offline");
  try {
    for (let n = 0; n < 5; n++) await processImport(p.id);
    const exhausted = await getImport(p.id);
    assert.equal(exhausted.attempts, 3);
    assert.equal(exhausted.state, "FAILED_RETRYABLE");
    const retried = await actOnImport(p.id, "retry", {
      revision: exhausted.revision,
      idempotencyKey: randomUUID(),
    });
    assert.equal(retried.attempts, 0);
  } finally {
    await rename(output + "-offline", output);
  }
  await processImport(p.id);
  assert.equal((await getImport(p.id)).state, "IMPORTED");
  assert.deepEqual(await readFile(f.original), f.bytes);
});

test("an interrupted staging copy is discarded and published once under the original key", async () => {
  enabled();
  const f = await fixture(12);
  const key = randomUUID(),
    p = await preview(f.open);
  await approve(p, key);
  const killed = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "import {processImport} from './packages/importer/execution.ts'; await processImport('" +
        p.id +
        "',{onChunk:async()=>process.kill(process.pid,'SIGKILL')});",
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.equal((await getImport(p.id)).state, "STAGING");
  assert.ok(!(await readdir(output)).includes(f.name));
  await recoverImports();
  assert.equal((await getImport(p.id)).state, "FAILED_RETRYABLE");
  await processImport(p.id);
  assert.equal((await approve(p, key)).state, "IMPORTED");
  assert.equal(
    (await readdir(output)).filter((x) => x.includes("Harbor 12")).length,
    1,
  );
  assert.deepEqual(await readFile(f.original), f.bytes);
});
test("a file that never stabilizes times out without modifying the inbox", async () => {
  const name = "still arriving.cbz";
  const original = archive(13);
  await writeFile(join(inbox, name), original);
  await scan();
  const job = await load(name);
  assert.equal(job.state, "STABILIZING");
  await pool.query(
    "UPDATE import_jobs SET created_at=now()-interval '2 days' WHERE id=$1",
    [job.id],
  );
  process.env.IMPORT_STABLE_MS = "600000";
  try {
    await scan();
    const failed = await getImport(job.id);
    assert.equal(failed.state, "FAILED_PERMANENT");
    assert.equal(failed.errorCode, "stability_timeout");
    assert.deepEqual(await readFile(join(inbox, name)), original);
  } finally {
    process.env.IMPORT_STABLE_MS = "0";
  }
});

test("only one competing approval reserves a destination and the loser can preview keep-both", async () => {
  enabled();
  const a = await fixture(14),
    b = await fixture(15);
  await matchAndStore(a.open.fileId);
  process.env.IMPORT_NAME_TEMPLATE = "occupied.cbz";
  try {
    const plans = await Promise.all([preview(a.open), preview(b.open)]);
    const claims = await Promise.allSettled(plans.map((p) => approve(p)));
    const accepted = claims.findIndex((r) => r.status === "fulfilled");
    assert.ok(accepted >= 0);
    const rejected = claims[1 - accepted];
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.reason.code, "reservation_conflict");
    const winner = plans[accepted],
      loser = plans[1 - accepted];
    await processImport(winner.id);
    assert.equal((await getImport(winner.id)).state, "IMPORTED");
    const target = join(output, "occupied.cbz");
    const bytes = await readFile(target);
    const next = await preview(loser, "keep-both");
    assert.notEqual(next.manifest.destination, "occupied.cbz");
    await approve(next);
    await processImport(next.id);
    assert.equal((await getImport(next.id)).state, "IMPORTED");
    assert.deepEqual(await readFile(target), bytes);
    assert.deepEqual(await readFile(a.original), a.bytes);
    assert.deepEqual(await readFile(b.original), b.bytes);
  } finally {
    process.env.IMPORT_NAME_TEMPLATE = "{title}.cbz";
  }
});

test("a stale decision at COMMITTING can be reviewed again without publication", async () => {
  enabled();
  const f = await fixture(16),
    approved = await approve(await preview(f.open));
  await processImport(approved.id, {
    beforeCommit: async () => {
      await matchAndStore(f.open.fileId);
    },
  });
  const stale = await getImport(approved.id);
  assert.equal(stale.state, "NEEDS_REVIEW");
  assert.equal(stale.errorCode, "stale_preview");
  assert.ok(!(await readdir(output)).includes(f.name));
  await assert.rejects(approve(stale), { code: "preview_required" });
  await approve(await preview(stale));
  await processImport(stale.id);
  assert.equal((await getImport(stale.id)).state, "IMPORTED");
  assert.deepEqual(await readFile(f.original), f.bytes);
});
test("a foreign file between final recheck and link is preserved and releases the reservation", async () => {
  const f = await fixture(17),
    approved = await approve(await preview(f.open));
  await processImport(approved.id, {
    beforePublish: async () => {
      await writeFile(f.final, "racing file", { flag: "wx" });
    },
  });
  const blocked = await getImport(approved.id);
  assert.equal(blocked.state, "NEEDS_REVIEW");
  assert.equal(blocked.errorCode, "destination_exists");
  await approve(await preview(blocked, "keep-both"));
  await processImport(blocked.id);
  assert.equal((await getImport(blocked.id)).state, "IMPORTED");
  assert.equal(await readFile(f.final, "utf8"), "racing file");
  assert.deepEqual(await readFile(f.original), f.bytes);
});
test("killing the ComicInfo rewrite leaves a known private part that the worker can restage", async () => {
  const f = await fixture(18),
    approved = await approve(await preview(f.open));
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "import {processImport} from './packages/importer/execution.ts'; await processImport('" +
        approved.id +
        "',{onRewrite:async()=>process.kill(process.pid,'SIGKILL')});",
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.equal((await getImport(approved.id)).state, "WRITING_METADATA");
  const stage =
    ".manga-import-" +
    (
      await pool.query("SELECT stage_id FROM import_jobs WHERE id=$1", [
        approved.id,
      ])
    ).rows[0].stage_id;
  assert.ok((await readFile(join(output, stage, "rewrite.part"))).length > 0);
  assert.ok(!(await readdir(output)).includes(f.name));
  await processImport(approved.id);
  assert.equal((await getImport(approved.id)).state, "FAILED_RETRYABLE");
  await processImport(approved.id);
  assert.equal((await getImport(approved.id)).state, "IMPORTED");
  assert.ok(!(await readdir(output)).includes(stage));
  assert.deepEqual(await readFile(f.original), f.bytes);
});

test("catalog punctuation is rendered losslessly in filenames and path separators are refused", async () => {
  const { renderName } = await import("../packages/importer/planning");
  assert.equal(
    renderName({ title: "Rain: {Part 2}?!" }),
    "Rain\uff1a {Part 2}\uff1f!.cbz",
  );
  assert.throws(() => renderName({ title: "../redirect" }), {
    code: "invalid_destination_name",
  });
});

test("copy and rewrite release catalog and scanner locks, and later moves retain job history", async () => {
  const f = await fixture(19),
    j = await approve(await preview(f.open));
  const unlocked = async () => {
    await pool.query(
      "SELECT 1 FROM library_files WHERE id=$1 FOR UPDATE NOWAIT",
      [j.fileId],
    );
    await pool.query(
      `SELECT 1 FROM releases r JOIN editions e ON e.id=r.edition_id
      JOIN publication_series s ON s.id=e.series_id JOIN publishers p ON p.id=s.publisher_id
      WHERE r.id=$1 FOR UPDATE OF r,e,s,p NOWAIT`,
      [f.release],
    );
  };
  await processImport(j.id, { onChunk: unlocked, onRewrite: unlocked });
  const imported = await getImport(j.id);
  assert.equal(imported.state, "IMPORTED", JSON.stringify(imported));
  const moved = "moved archive.cbz";
  await rename(f.original, join(inbox, moved));
  await scan();
  await scan();
  const res = await pool.query(
    "SELECT f.relative_path,j.id FROM library_files f JOIN import_jobs j ON j.file_id=f.id WHERE f.id=$1",
    [j.fileId],
  );
  assert.deepEqual(res.rows, [{ relative_path: moved, id: j.id }]);
  assert.deepEqual(await getImport(j.id), imported);
});

test("a vanished source before the link releases the reservation and permits cancellation", async () => {
  const f = await fixture(20),
    approved = await approve(await preview(f.open));
  const away = join(tmp, "offline.cbz");
  await processImport(approved.id, {
    beforeCommit: () => rename(f.original, away),
  });
  const blocked = await getImport(approved.id);
  assert.equal(blocked.state, "NEEDS_REVIEW");
  assert.equal(blocked.errorCode, "ENOENT");
  assert.ok(!(await readdir(output)).includes(f.name));
  const cancelled = await actOnImport(approved.id, "cancel", {
    revision: blocked.revision,
    idempotencyKey: randomUUID(),
  });
  assert.equal(cancelled.state, "CANCELLED");
  assert.deepEqual(await readFile(away), f.bytes);
  await rename(away, f.original);
  await scan();
  assert.equal((await load(f.name)).state, "CANCELLED");
});
test("keep-both reports an overlong alternate name without touching the existing file", async () => {
  const f = await fixture(21);
  const base = "x".repeat(230) + ".cbz";
  process.env.IMPORT_NAME_TEMPLATE = base;
  try {
    const existing = join(output, base);
    await writeFile(existing, "prior", { flag: "wx" });
    await assert.rejects(preview(f.open, "keep-both"), {
      code: "invalid_destination_name",
    });
    assert.equal(await readFile(existing, "utf8"), "prior");
  } finally {
    process.env.IMPORT_NAME_TEMPLATE = "{title}.cbz";
  }
});
