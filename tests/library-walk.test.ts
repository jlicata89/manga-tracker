import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathEvidence } from "../packages/library/evidence";
import { mapLimit } from "../packages/library/fingerprint";
import {
  classifyReadError,
  isInside,
  openContained,
  sha256Handle,
} from "../packages/library/read";
import {
  RootConfigurationError,
  compareSegments,
  directoryBeforeCheckpoint,
  pathsOverlap,
  underAnyPrefix,
  validateRootInput,
} from "../packages/library/paths";
import {
  ListingUnsupportedError,
  RootUnavailableError,
  canListByHandle,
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

// The unit stage runs on Windows, which cannot list a directory through a handle; these tests opt into the by-path
// listing that scans refuse. The handle listing is exercised by tests/library-scan.integration.ts on Linux.
const pathListing = { allowPathListing: true } as const;

async function collect(
  root: string,
  options?: Parameters<typeof walkLibrary>[1],
) {
  const events: WalkEvent[] = [];
  for await (const event of walkLibrary(root, { ...pathListing, ...options }))
    events.push(event);
  return events;
}
/**
 * How an entry of a directory that was renamed inside the root, with a link to outside left in its place, is refused:
 * a by-path walk resolves it through the link; a handle walk still holds the renamed directory.
 */
const refused = async (relativePath: string): Promise<WalkEvent> =>
  (await canListByHandle())
    ? { kind: "skipped", relativePath, reason: "vanished", code: "MOVED" }
    : { kind: "outside", relativePath };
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

test("SHA-256 hashing reads an open handle, and mapLimit keeps order within its limit and stops at a failure", async () => {
  const dir = await tree([]);
  try {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 0x5a);
    const path = join(dir, "big.cbz");
    await writeFile(path, bytes);
    const handle = await open(path, "r");
    try {
      assert.equal(
        await sha256Handle(handle),
        createHash("sha256").update(bytes).digest("hex"),
      );
      const started = Date.now();
      await sha256Handle(handle, { bytesPerSecond: 16 * 1024 * 1024 });
      assert.ok(Date.now() - started >= 150, "the throttle slows the read");
      await assert.rejects(
        sha256Handle(handle, {
          signal: () => {
            throw new Error("stop");
          },
        }),
        /stop/,
      );
    } finally {
      await handle.close();
    }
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
  // Two workers: one fails at once, the other is busy. Once it finishes it must not start another item.
  const started: number[] = [];
  await assert.rejects(
    mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      if (n === 2) throw new Error("boom");
      await new Promise((r) => setTimeout(r, 20));
      return n;
    }),
    /boom/,
  );
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(started, [1, 2], "nothing new starts after a failure");
});

test("mapLimit settles only after every call in flight has, and asks them to stop", async () => {
  const tick = () => new Promise((r) => setTimeout(r, 10));
  // Item 1 reads for up to 2 s and still has cleanup to do when it stops; item 2 fails while it runs.
  let running = 0;
  let stopSeen = false;
  const started = Date.now();
  await assert.rejects(
    mapLimit([1, 2, 3], 2, async (n, stopped) => {
      if (n === 3) throw new Error("item 3 must not start");
      if (n === 2) {
        await tick();
        throw new Error("first failure");
      }
      running++;
      try {
        for (let i = 0; i < 200; i++) {
          if (stopped.aborted) {
            stopSeen = true;
            throw new Error("later failure");
          }
          await tick();
        }
        return n;
      } finally {
        await new Promise((r) => setTimeout(r, 30));
        running--;
      }
    }),
    /first failure/,
    "the first failure is reported, not a later one",
  );
  assert.equal(running, 0, "no call is still running once mapLimit rejects");
  assert.ok(stopSeen, "the call in flight was asked to stop");
  assert.ok(Date.now() - started < 1000, "and stopped early");
});

test("a throttled hash notices a stop request while it waits", async () => {
  const dir = await tree([]);
  try {
    const path = join(dir, "slow.cbz");
    await writeFile(path, Buffer.alloc(2 * 1024 * 1024, 0x33));
    const handle = await open(path, "r");
    try {
      // At 512 KiB/s each 1 MiB read is followed by a wait of about 2 s; the stop comes 150 ms in.
      const started = Date.now();
      await assert.rejects(
        sha256Handle(handle, {
          bytesPerSecond: 512 * 1024,
          signal: () => {
            if (Date.now() - started > 150) throw new Error("stop");
          },
        }),
        /stop/,
      );
      assert.ok(Date.now() - started < 600, "stopped during the wait");
    } finally {
      await handle.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a file is read only if it is still the walked file and inside the root", async (t) => {
  const outside = await tree(["elsewhere/secret.cbz"]);
  const root = await tree(["a.cbz", "b.cbz"]);
  try {
    const rootReal = await realpath(root);
    const walked = await lstat(join(root, "a.cbz"), { bigint: true });
    const ok = await openContained(join(root, "a.cbz"), rootReal, walked);
    assert.ok("handle" in ok);
    await ok.handle.close();

    // Replaced by another file between the walk and the read.
    await rename(join(root, "b.cbz"), join(root, "a.cbz"));
    const replaced = await openContained(join(root, "a.cbz"), rootReal, walked);
    assert.deepEqual(replaced, { failure: "replaced", code: "IDENTITY" });

    // A parent directory that now leads outside the root.
    try {
      await symlink(
        join(outside, "elsewhere"),
        join(root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      t.skip("cannot create a directory link here");
      return;
    }
    const through = join(root, "linked", "secret.cbz");
    const outsideStat = await lstat(through, { bigint: true });
    assert.deepEqual(await openContained(through, rootReal, outsideStat), {
      failure: "replaced",
      code: "OUTSIDE_ROOT",
    });
    assert.equal(isInside(join(rootReal, "x", "y.cbz"), rootReal), true);
    assert.equal(isInside(rootReal + "-other", rootReal), false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("read errors: permission is retried, a vanished or relinked file is skipped, anything else stops the scan", () => {
  const error = (code: string) => Object.assign(new Error(code), { code });
  assert.equal(classifyReadError(error("EACCES")), "permission");
  assert.equal(classifyReadError(error("EPERM")), "permission");
  assert.equal(classifyReadError(error("ENOENT")), "vanished");
  assert.equal(classifyReadError(error("ELOOP")), "replaced");
  for (const code of ["EIO", "ESTALE", "ENOTCONN", "EHOSTDOWN", "UNKNOWN"])
    assert.equal(classifyReadError(error(code)), "fatal", code);
  assert.equal(classifyReadError(new Error("no code")), "fatal");
});

test("a leading byte order mark in a name is kept", async () => {
  const root = await tree(["﻿Book.cbz", "Book.cbz"]);
  try {
    assert.deepEqual(files(await collect(root)).sort(), [
      "Book.cbz",
      "﻿Book.cbz",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a directory replaced by a link after its parent was listed is not descended", async (t) => {
  const outside = await tree(["secret/outside.cbz"]);
  const root = await tree(["a.cbz", "b/inside.cbz"]);
  try {
    const walk = walkLibrary(root, pathListing);
    const first = await walk.next();
    assert.equal(
      first.value?.kind === "file" && first.value.relativePath,
      "a.cbz",
    );
    // The root's listing already said "b" is a directory; swap it for a link before the walk reaches it.
    await rm(join(root, "b"), { recursive: true });
    try {
      await symlink(
        join(outside, "secret"),
        join(root, "b"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      await walk.return(undefined);
      t.skip("cannot create a directory link here");
      return;
    }
    const rest: WalkEvent[] = [];
    for await (const event of walk) rest.push(event);
    assert.deepEqual(rest, [{ kind: "symlink", relativePath: "b" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a parent replaced by a link after it was listed cannot bring outside files into the walk", async (t) => {
  const outside = await tree(["secret/y.cbz"]);
  const root = await tree(["b/x.cbz", "b/y.cbz"]);
  try {
    const walk = walkLibrary(root, pathListing);
    const first = await walk.next();
    assert.equal(
      first.value?.kind === "file" && first.value.relativePath,
      "b/x.cbz",
    );
    // "b" was listed (x.cbz, y.cbz) before this swap; y.cbz is now reached through a link to outside the root.
    await rename(join(root, "b"), join(root, "b-moved-away"));
    try {
      await symlink(
        join(outside, "secret"),
        join(root, "b"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      await walk.return(undefined);
      t.skip("cannot create a directory link here");
      return;
    }
    const rest: WalkEvent[] = [];
    for await (const event of walk) rest.push(event);
    assert.deepEqual(
      rest.filter((e) => e.kind !== "symlink"),
      [await refused("b/y.cbz")],
      JSON.stringify(rest),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a subdirectory reached through a replaced ancestor is reported once and not listed", async (t) => {
  const outside = await tree([
    "secret/deeper/one.cbz",
    "secret/deeper/two.cbz",
  ]);
  const root = await tree(["a/0.cbz", "a/deeper/one.cbz"]);
  try {
    const walk = walkLibrary(root, pathListing);
    const first = await walk.next();
    assert.equal(
      first.value?.kind === "file" && first.value.relativePath,
      "a/0.cbz",
    );
    // "a" was listed (0.cbz, deeper) before this swap; "a/deeper" now resolves to a real directory outside the root.
    await rename(join(root, "a"), join(root, "a-moved-away"));
    try {
      await symlink(
        join(outside, "secret"),
        join(root, "a"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      await walk.return(undefined);
      t.skip("cannot create a directory link here");
      return;
    }
    const rest: WalkEvent[] = [];
    for await (const event of walk) rest.push(event);
    assert.deepEqual(
      rest.filter((e) => e.kind !== "symlink"),
      [await refused("a/deeper")],
      JSON.stringify(rest),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("without a verified handle listing, a walk is refused unless the caller opts into listing by path", async (t) => {
  if (await canListByHandle()) {
    t.skip("this host lists directories through handles");
    return;
  }
  const root = await tree(["a/x.cbz"]);
  try {
    await assert.rejects(walkLibrary(root).next(), ListingUnsupportedError);
    assert.deepEqual(files(await collect(root)), ["a/x.cbz"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a root that is not the directory the caller verified is refused before anything is listed", async () => {
  const root = await tree(["a/x.cbz"]);
  const other = await tree(["b/y.cbz"]);
  try {
    const real = await realpath(root);
    const s = await lstat(real, { bigint: true });
    const verified = { real, dev: s.dev, ino: s.ino };
    assert.deepEqual(files(await collect(root, { expectedRoot: verified })), [
      "a/x.cbz",
    ]);
    // The same path now holds a different directory.
    await rename(root, root + "-old");
    await rename(other, root);
    const events: WalkEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of walkLibrary(root, {
        ...pathListing,
        expectedRoot: verified,
      }))
        events.push(event);
    }, RootUnavailableError);
    assert.deepEqual(events, [], "nothing was listed");
    // A different real path is refused as well.
    await assert.rejects(
      walkLibrary(root + "-old", {
        ...pathListing,
        expectedRoot: verified,
      }).next(),
      RootUnavailableError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(root + "-old", { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});
