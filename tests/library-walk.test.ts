import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathEvidence } from "../packages/library/evidence";
import { mapLimit, sha256File } from "../packages/library/fingerprint";
import {
  RootConfigurationError,
  compareSegments,
  directoryBeforeCheckpoint,
  pathsOverlap,
  underAnyPrefix,
  validateRootInput,
} from "../packages/library/paths";
import {
  RootUnavailableError,
  walkLibrary,
  type WalkEvent,
} from "../packages/library/walk";

async function tree(files: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "mt-walk-"));
  for (const file of files) {
    const path = join(dir, ...file.split("/"));
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, file);
  }
  return dir;
}

async function collect(
  root: string,
  options?: Parameters<typeof walkLibrary>[1],
) {
  const events: WalkEvent[] = [];
  for await (const event of walkLibrary(root, options)) events.push(event);
  return events;
}
const files = (events: WalkEvent[]) =>
  events.flatMap((e) => (e.kind === "file" ? [e.relativePath] : []));

test("the walk is depth-first in checkpoint order and resumes exactly after a checkpoint", async () => {
  const names = [
    "b/02.cbz",
    "a.cbz",
    "a/x/1.cbz",
    "a/y.cbz",
    "B.cbz",
    "a b/z.cbz",
    "c/d/e/f.cbz",
    "c/d.cbz",
    "10.cbz",
    "9.cbz",
  ];
  const root = await tree(names);
  try {
    const all = files(await collect(root));
    assert.deepEqual(new Set(all), new Set(names));
    const sorted = [...all].sort((x, y) =>
      compareSegments(x.split("/"), y.split("/")),
    );
    assert.deepEqual(all, sorted, "walk order is checkpoint order");
    for (let i = 0; i < all.length; i++) {
      const resumed = files(await collect(root, { after: all[i].split("/") }));
      assert.deepEqual(resumed, all.slice(i + 1), `resume after ${all[i]}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only CBZ files are reported; hidden, system and configured directories are skipped", async () => {
  const root = await tree([
    "Series/v01.cbz",
    "Series/v02.CBZ",
    "Series/notes.txt",
    "Series/cover.jpg",
    "Series/.hidden.cbz",
    ".comicinfo-staging-abc/archive.cbz",
    "@eaDir/thumb.cbz",
    "#recycle/old.cbz",
    "Skip Me/a.cbz",
    "Keep/Skip Me Not/a.cbz",
  ]);
  try {
    assert.deepEqual(
      files(await collect(root, { excludedNames: ["Skip Me"] })),
      ["Keep/Skip Me Not/a.cbz", "Series/v01.cbz", "Series/v02.CBZ"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("non-ASCII names are kept exactly as stored, including composed and decomposed forms", async () => {
  const composed = "Café/進撃の巨人 第1巻.cbz";
  const decomposed = "Cafe\u0301/Ōkami.cbz";
  const root = await tree([composed, decomposed]);
  try {
    const found = files(await collect(root));
    assert.ok(found.includes(composed));
    // Some filesystems normalize names themselves; whatever they store is reported unchanged.
    assert.equal(found.length, 2);
    assert.ok(found.every((name) => name.endsWith(".cbz")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("symbolic links and junctions are reported and never followed", async (t) => {
  const outside = await tree(["secret/outside.cbz"]);
  const root = await tree(["inside.cbz"]);
  try {
    try {
      await symlink(
        join(outside, "secret"),
        join(root, "link"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      t.skip("cannot create a directory link here");
      return;
    }
    const events = await collect(root);
    assert.deepEqual(files(events), ["inside.cbz"]);
    assert.deepEqual(
      events.filter((e) => e.kind === "symlink").map((e) => e.relativePath),
      ["link"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("an unreadable directory is reported as skipped and the walk continues", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("permissions cannot be withdrawn here");
    return;
  }
  const root = await tree(["a/locked/x.cbz", "b.cbz"]);
  await chmod(join(root, "a", "locked"), 0o000);
  try {
    const events = await collect(root);
    assert.deepEqual(files(events), ["b.cbz"]);
    assert.deepEqual(
      events.filter((e) => e.kind === "skipped").map((e) => e.relativePath),
      ["a/locked"],
    );
  } finally {
    await chmod(join(root, "a", "locked"), 0o755);
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing root or a file in its place is unavailable, never an empty library", async () => {
  const dir = await tree(["file.cbz"]);
  try {
    await assert.rejects(collect(join(dir, "missing")), RootUnavailableError);
    await assert.rejects(collect(join(dir, "file.cbz")), RootUnavailableError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkpoint helpers: directory pruning and skipped prefixes", () => {
  const checkpoint = ["b", "m", "file.cbz"];
  assert.equal(directoryBeforeCheckpoint(["a"], checkpoint), true);
  assert.equal(directoryBeforeCheckpoint(["b"], checkpoint), false, "prefix");
  assert.equal(directoryBeforeCheckpoint(["b", "a"], checkpoint), true);
  assert.equal(directoryBeforeCheckpoint(["b", "m"], checkpoint), false);
  assert.equal(directoryBeforeCheckpoint(["c"], checkpoint), false);
  assert.equal(directoryBeforeCheckpoint(["a"], undefined), false);
  assert.equal(underAnyPrefix("a/b/c.cbz", ["a/b"]), true);
  assert.equal(underAnyPrefix("a/bc/c.cbz", ["a/b"]), false);
  assert.equal(underAnyPrefix("a/b", ["a/b"]), true);
});

test("roots must be absolute and may not contain one another", () => {
  const base = process.platform === "win32" ? "C:\\data" : "/data";
  const sep = process.platform === "win32" ? "\\" : "/";
  assert.equal(pathsOverlap(base + sep + "manga", base + sep + "manga"), true);
  assert.equal(
    pathsOverlap(base + sep + "manga", base + sep + "manga" + sep + "inbox"),
    true,
  );
  assert.equal(
    pathsOverlap(base + sep + "manga" + sep + "inbox", base + sep + "manga"),
    true,
  );
  assert.equal(
    pathsOverlap(base + sep + "manga", base + sep + "manga-inbox"),
    false,
    "a shared name prefix is not containment",
  );
  assert.throws(
    () => validateRootInput("x", "relative/path"),
    RootConfigurationError,
  );
  assert.throws(() => validateRootInput("", base), RootConfigurationError);
  assert.throws(
    () => validateRootInput("x", base + "\u0001"),
    RootConfigurationError,
  );
});

test("file names and parent directories give alternate evidence, never facts", () => {
  assert.deepEqual(
    pathEvidence("Attack on Titan/Attack on Titan v01 (2012) (Digital).cbz"),
    {
      fileName: "Attack on Titan v01 (2012) (Digital).cbz",
      series: "Attack on Titan",
      volume: "1",
      year: 2012,
      tags: ["Digital"],
      editionHints: ["digital"],
      parents: ["Attack on Titan"],
    },
  );
  const omnibus = pathEvidence(
    "Manga/One Piece/One Piece Omnibus Vol. 01-03 [Group].cbz",
  );
  assert.equal(omnibus.series, "One Piece Omnibus");
  assert.equal(omnibus.volume, "1-3");
  assert.deepEqual(omnibus.tags, ["Group"]);
  assert.deepEqual(omnibus.editionHints, ["omnibus"]);
  assert.deepEqual(omnibus.parents, ["One Piece", "Manga"]);
  assert.equal(pathEvidence("Berserk_Deluxe_Volume_2.cbz").volume, "2");
  assert.equal(
    pathEvidence("Berserk_Deluxe_Volume_2.cbz").series,
    "Berserk Deluxe",
  );
  assert.equal(pathEvidence("Chainsaw Man c097.cbz").chapter, "97");
  assert.equal(pathEvidence("Chainsaw Man #12.cbz").volume, "12");
  assert.equal(pathEvidence("Witch Hat Atelier 010.cbz").volume, "10");
  assert.equal(pathEvidence("Vinland Saga 2.5.cbz").volume, "2.5");
  const plain = pathEvidence("進撃の巨人 第1巻.cbz");
  assert.equal(plain.fileName, "進撃の巨人 第1巻.cbz");
  assert.equal(plain.volume, undefined, "unknown conventions are left alone");
  assert.equal(pathEvidence("Part 2 Story.cbz").volume, undefined);
});

test("SHA-256 hashing streams the file, and mapLimit keeps order within its limit", async () => {
  const dir = await tree([]);
  try {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 0x5a);
    const path = join(dir, "big.cbz");
    await writeFile(path, bytes);
    assert.equal(
      await sha256File(path),
      createHash("sha256").update(bytes).digest("hex"),
    );
    const started = Date.now();
    await sha256File(path, { bytesPerSecond: 16 * 1024 * 1024 });
    assert.ok(Date.now() - started >= 150, "the throttle slows the read");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  let active = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, n * 3));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
});
