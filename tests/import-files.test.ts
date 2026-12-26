import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { inspectCbz } from "../packages/comicinfo/index.ts";
import {
  cleanupStage,
  FileSafetyError,
  inspectSource,
  outputHash,
  publishStage,
  quarantineSource,
  rewriteStage,
  rootIdentity,
  stageSource,
  validateName,
  verifyStage,
} from "../packages/importer/files.ts";
import {
  buildZip,
  comicInfo,
  pages,
  tempWorkspace,
} from "./support/zip-builder.ts";

const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const linux = {
  skip:
    process.platform !== "linux" && "directory handle imports require Linux",
};
const title = "Garden \u82b1 2.cbz";

test("the destination is one portable, lossless CBZ name", async () => {
  validateName(title);
  validateName("Garden 1.5.CBZ");
  for (const name of [
    "",
    ".cbz",
    ".hidden.cbz",
    "CON.cbz",
    "prn .cbz",
    "COM1.alt.cbz",
    "COM\u00b9.cbz",
    "Lpt2.cbz",
    "NUL.cbz",
    "root/a.cbz",
    "../x.cbz",
    "a\\b.cbz",
    "z:stream.cbz",
    "x?.cbz",
    "\0a.cbz",
    "\ud800.cbz",
    "x.cbz.",
    "x.zip",
    "x.cbz\n",
    "x".repeat(252) + ".cbz",
  ]) {
    assert.throws(() => validateName(name), FileSafetyError, name);
  }
  if (process.platform !== "linux")
    await assert.rejects(rootIdentity("/unsupported"), FileSafetyError);
});

async function fixture(
  t: TestContext,
  data = buildZip([
    ...pages(3),
    comicInfo("<ComicInfo><Title>Old</Title></ComicInfo>"),
  ]),
) {
  const ws = await tempWorkspace();
  t.after(ws.cleanup);
  const root = ws.path("out");
  const inbox = ws.path("in");
  const file = join(inbox, "sub", "book.cbz");
  await mkdir(root);
  await mkdir(join(inbox, "sub"), { recursive: true });
  await writeFile(file, data);
  const identity = await rootIdentity(root);
  const stage = randomUUID();
  const source = {
    root: inbox,
    relative: "sub/book.cbz",
    sha256: digest(data),
  };
  const dir = join(root, ".manga-import-" + stage);
  return { ws, source, file, root, identity, stage, dir, data };
}

test(
  "copy, rewrite and verify before no-replace publication and targeted cleanup",
  linux,
  async (t) => {
    const { source, file, root, identity, stage, data } = await fixture(t);
    const document = await inspectSource(source);
    assert.equal(document.fields.Title, "Old");
    document.fields.Title = "New";
    await stageSource(source, root, identity, stage);
    await assert.rejects(stageSource(source, root, identity, stage), {
      code: "EEXIST",
    });
    const sha = await rewriteStage(
      root,
      identity,
      stage,
      source.sha256,
      document,
    );
    // A worker killed before the rewrite checkpoint leaves ready.part behind.
    await assert.rejects(
      rewriteStage(root, identity, stage, source.sha256, document),
      { code: "EEXIST" },
    );
    await verifyStage(root, identity, stage, sha);
    assert.equal(await outputHash(root, identity, title), null);
    const destination = join(root, title);
    // A destination appearing after the preview wins, even in the last instant before link().
    await writeFile(destination, "keep");
    await assert.rejects(publishStage(root, identity, stage, sha, title), {
      code: "EEXIST",
    });
    assert.equal(await readFile(destination, "utf8"), "keep");
    await unlink(destination);
    await publishStage(root, identity, stage, sha, title);
    assert.equal(await outputHash(root, identity, title), sha);
    await assert.rejects(publishStage(root, identity, stage, sha, title), {
      code: "EEXIST",
    });
    await cleanupStage(root, identity, stage);
    await cleanupStage(root, identity, stage);
    assert.deepEqual(await readdir(root), [title]);
    const imported = await inspectCbz(destination);
    assert.ok(imported.valid && imported.contentsVerified);
    assert.equal(imported.comicInfo.document?.fields.Title, "New");
    assert.deepEqual(imported.pages, (await inspectCbz(file)).pages);
    assert.deepEqual(await readFile(file), data);
  },
);

test(
  "an interrupted process leaves only a private partial copy, then a fresh attempt succeeds",
  linux,
  async (t) => {
    const big = buildZip([
      ...pages(2),
      { name: "notes.bin", data: randomBytes(2 * 1024 * 1024) },
    ]);
    const { source, file, root, identity, stage, dir } = await fixture(t, big);
    const url = new URL("../packages/importer/files.ts", import.meta.url);
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        "import { stageSource } from " +
          JSON.stringify(url.href) +
          ";\n" +
          "await stageSource(...JSON.parse(process.argv[1]),async()=>process.kill(process.pid,'SIGKILL'));",
        JSON.stringify([source, root, identity, stage]),
      ],
      { timeout: 30000, encoding: "utf8" },
    );
    assert.equal(child.signal, "SIGKILL", child.stderr);
    const size = (await stat(join(dir, "inbox.part"))).size;
    assert.ok(size > 0 && size < big.length);
    assert.equal(await outputHash(root, identity, title), null);
    await assert.rejects(
      rewriteStage(
        root,
        identity,
        stage,
        source.sha256,
        await inspectSource(source),
      ),
      FileSafetyError,
    );
    await cleanupStage(root, identity, stage);
    const retry = randomUUID();
    await stageSource(source, root, identity, retry);
    const sha = await rewriteStage(
      root,
      identity,
      retry,
      source.sha256,
      await inspectSource(source),
    );
    await verifyStage(root, identity, retry, sha);
    await publishStage(root, identity, retry, sha, title);
    await cleanupStage(root, identity, retry);
    assert.deepEqual(await readdir(root), [title]);
    assert.deepEqual(await readFile(file), big);
  },
);

test(
  "changed source bytes, tampered output and invalid stage identifiers are refused",
  linux,
  async (t) => {
    const { source, file, root, identity, stage, dir } = await fixture(t);
    const other = { ...source, sha256: "0".repeat(64) };
    await assert.rejects(inspectSource(other), FileSafetyError);
    await assert.rejects(
      stageSource(source, root, identity, "../elsewhere"),
      FileSafetyError,
    );
    await assert.rejects(
      stageSource(source, root, "replaced", stage),
      FileSafetyError,
    );
    await assert.rejects(
      stageSource(other, root, identity, stage),
      FileSafetyError,
    );
    await cleanupStage(root, identity, stage);
    const document = await inspectSource(source);
    await stageSource(source, root, identity, stage);
    const sha = await rewriteStage(
      root,
      identity,
      stage,
      source.sha256,
      document,
    );
    await writeFile(join(dir, "ready.part"), "bad");
    await assert.rejects(
      verifyStage(root, identity, stage, sha),
      FileSafetyError,
    );
    await assert.rejects(
      publishStage(root, identity, stage, sha, title),
      FileSafetyError,
    );
    await cleanupStage(root, identity, stage);
    assert.deepEqual(await readdir(root), []);
    assert.equal(digest(await readFile(file)), source.sha256);
  },
);

test(
  "relative paths, linked inbox ancestors, destination links and root swaps cannot redirect I/O",
  linux,
  async (t) => {
    const { source, ws, file, root, identity, stage, data } = await fixture(t);
    const elsewhere = ws.path("elsewhere");
    await mkdir(elsewhere);
    await symlink(join(source.root, "sub"), join(source.root, "alias"), "dir");
    for (const relative of [
      "alias/book.cbz",
      "../in/sub/book.cbz",
      "sub\\book.cbz",
      "/book.cbz",
    ]) {
      await assert.rejects(
        inspectSource({ ...source, relative }),
        FileSafetyError,
      );
    }
    await symlink(file, join(root, title));
    await assert.rejects(outputHash(root, identity, title), FileSafetyError);
    await assert.rejects(
      stageSource(source, root, identity, stage, async () => {
        await rename(root, ws.path("old-output"));
        await symlink(elsewhere, root, "dir");
      }),
      FileSafetyError,
    );
    await assert.rejects(cleanupStage(root, identity, stage), FileSafetyError);
    assert.deepEqual(await readdir(elsewhere), []);
    assert.deepEqual(await readFile(file), data);
  },
);

test(
  "disk and permission errors abort the private copy with their original codes",
  linux,
  async (t) => {
    const { source, file, root, identity, data } = await fixture(t);
    for (const code of ["ENOSPC", "EACCES", "ESTALE"]) {
      const stage = randomUUID();
      await assert.rejects(
        stageSource(source, root, identity, stage, async () => {
          throw Object.assign(new Error("disk fault"), { code });
        }),
        { code },
      );
      await cleanupStage(root, identity, stage);
      assert.deepEqual(await readdir(root), []);
      assert.deepEqual(await readFile(file), data);
    }
  },
);

test(
  "corrupt inbox bytes can be copied into quarantine once and never replace another file",
  linux,
  async (t) => {
    const { source, file, root, identity, stage, data } = await fixture(
      t,
      Buffer.from("corrupt"),
    );
    await assert.rejects(inspectSource(source), FileSafetyError);
    await quarantineSource(source, root, identity, stage);
    await quarantineSource(source, root, identity, stage);
    const names = await readdir(root);
    assert.deepEqual(names, [".manga-quarantine-" + stage + ".bin"]);
    const copy = join(root, names[0]);
    assert.deepEqual(await readFile(copy), data);
    await writeFile(copy, "protected");
    await assert.rejects(
      quarantineSource(source, root, identity, stage),
      FileSafetyError,
    );
    assert.equal(await readFile(copy, "utf8"), "protected");
    assert.deepEqual(await readFile(file), data);
  },
);

test(
  "cleanup is bound to the private attempt and preserves unrecorded files",
  linux,
  async (t) => {
    const { source, file, root, identity, stage, dir, data } = await fixture(t);
    await stageSource(source, root, identity, stage);
    const extra = join(dir, "unrelated");
    await writeFile(extra, "preserve");
    await assert.rejects(cleanupStage(root, identity, stage), FileSafetyError);
    assert.equal(await readFile(extra, "utf8"), "preserve");
    await unlink(extra);
    await rename(dir, dir + "-original");
    await mkdir(dir, { mode: 0o700 });
    await writeFile(
      join(dir, "owner"),
      await readFile(join(dir + "-original", "owner")),
    );
    await writeFile(join(dir, "inbox.part"), "unrelated");
    await assert.rejects(cleanupStage(root, identity, stage), FileSafetyError);
    assert.equal(await readFile(join(dir, "inbox.part"), "utf8"), "unrelated");
    assert.deepEqual(await readFile(file), data);
  },
);
