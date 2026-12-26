// All source and target access uses pinned Linux directory handles. Never rebuild a write path from
// a realpath string. Only this process's private staging area may contain incomplete output.
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  emptyDocument,
  inspectHandle,
  writeCbzWithComicInfo,
  type ComicInfoDocument,
} from "../comicinfo/index.ts";
import { pathsOverlap } from "../library/paths.ts";
import { sha256Handle } from "../library/read.ts";
import { fdPath } from "../library/walk.ts";

export type Source = { root: string; relative: string; sha256: string };
export class FileSafetyError extends Error {}

function check(valid: boolean, reason: string): asserts valid {
  if (!valid) throw new FileSafetyError(reason);
}

function safeComponent(name: string) {
  return (
    !!name &&
    name !== "." &&
    name !== ".." &&
    !/[\\/:]/.test(name) &&
    !Array.from(name).some((c) => c.charCodeAt(0) < 32) &&
    Buffer.from(name).toString() === name
  );
}

export function validateName(name: string): void {
  check(
    safeComponent(name) &&
      !/[<>?"*|]/.test(name) &&
      !name.startsWith(".") &&
      !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *\./i.test(
        name,
      ) &&
      /\.cbz$/i.test(name) &&
      Buffer.byteLength(name) <= 255,
    "unsafe CBZ destination name",
  );
}

function validateId(id: string) {
  check(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id,
    ),
    "invalid staging identifier",
  );
}

const isCode = (e: unknown, code: string) =>
  (e as NodeJS.ErrnoException)?.code === code;
const identityOf = (s: BigIntStats) => s.dev + ":" + s.ino;
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

type Directory = { handle: FileHandle; path: string; identity: string };

async function present(dir: Directory) {
  check(
    (await readlink(fdPath(dir.handle))) === dir.path &&
      (await realpath(dir.path)) === dir.path &&
      identityOf(await lstat(dir.path, { bigint: true })) === dir.identity,
    "the directory changed during import",
  );
}

async function directory<T>(
  path: string,
  use: (dir: Directory) => Promise<T>,
  parent?: Directory,
  identity?: string,
) {
  check(
    process.platform === "linux",
    "import requires Linux directory handles",
  );
  const expected = parent ? join(parent.path, path) : path;
  check(
    isAbsolute(expected) &&
      resolve(expected) === expected &&
      expected !== "/" &&
      (await realpath(expected)) === expected,
    "invalid or linked directory",
  );
  const handle = await open(
    parent ? join(fdPath(parent.handle), path) : path,
    directoryFlags,
  );
  try {
    const dir = {
      handle,
      path: expected,
      identity: identityOf(await handle.stat({ bigint: true })),
    };
    check(
      identity === undefined || identity === dir.identity,
      "the output root changed",
    );
    await present(dir);
    const result = await use(dir);
    await present(dir);
    return result;
  } finally {
    await handle.close();
  }
}

export async function rootIdentity(root: string): Promise<string> {
  return directory(root, async (d) => d.identity);
}

async function syncDir(dir: Directory) {
  try {
    await dir.handle.sync();
  } catch (error) {
    if (!isCode(error, "EINVAL") && !isCode(error, "ENOTSUP")) throw error;
  }
}

async function regular<T>(
  dir: Directory,
  name: string,
  use: (f: FileHandle) => Promise<T>,
) {
  const path = join(fdPath(dir.handle), name);
  const before = await lstat(path, { bigint: true });
  check(before.isFile(), "expected a regular file without symlinks");
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const unchanged = async () => {
      const s = await handle.stat({ bigint: true });
      check(
        identityOf(s) === identityOf(before) &&
          s.isFile() &&
          s.size === before.size &&
          s.mtimeNs === before.mtimeNs &&
          (await readlink(fdPath(handle))) === join(dir.path, name) &&
          identityOf(await lstat(path, { bigint: true })) ===
            identityOf(before),
        "file changed during import",
      );
    };
    await unchanged();
    const result = await use(handle);
    await unchanged();
    return result;
  } finally {
    await handle.close();
  }
}

function sourceFile<T>(
  source: Source,
  use: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  const segments = source.relative.split("/");
  check(
    segments.every(safeComponent) && /\.cbz$/i.test(source.relative),
    "unsafe inbox path",
  );
  function descend(dir: Directory, index: number): Promise<T> {
    const name = segments[index];
    return index === segments.length - 1
      ? regular(dir, name, use)
      : directory(name, (next) => descend(next, index + 1), dir);
  }
  return directory(source.root, (dir) => descend(dir, 0));
}

async function verifyHash(handle: FileHandle, sha: string) {
  check(
    (await sha256Handle(handle)) === sha,
    "archive does not match its recorded hash",
  );
}

export async function inspectSource(
  source: Source,
): Promise<ComicInfoDocument> {
  return sourceFile(source, async (file) => {
    await verifyHash(file, source.sha256);
    const archive = await inspectHandle(file, source.relative, {
      verifyContents: true,
    });
    const info = archive.comicInfo;
    check(
      archive.valid &&
        archive.contentsVerified &&
        ["parsed", "empty", "absent"].includes(info.status),
      "unsafe archive or unreadable ComicInfo",
    );
    return info.document ?? emptyDocument();
  });
}

async function hashAt(dir: Directory, name: string): Promise<string | null> {
  try {
    return await regular(dir, name, sha256Handle);
  } catch (error) {
    if (isCode(error, "ENOENT")) return null;
    throw error;
  }
}

export async function outputHash(
  root: string,
  identity: string,
  name: string,
): Promise<string | null> {
  validateName(name);
  return directory(root, (d) => hashAt(d, name), undefined, identity);
}

const sourceName = "inbox.part";
const readyName = "ready.part";
function stagingName(id: string) {
  validateId(id);
  return ".manga-import-" + id;
}

// Only a directory exclusively created by this attempt receives this marker. Bind the
// marker to both inodes so swapping one attempt for another cannot redirect cleanup.
async function withStage<T>(
  root: string,
  identity: string,
  id: string,
  use: (out: Directory, stage: Directory) => Promise<T>,
  create = false,
) {
  check(process.getuid?.() !== 0, "import staging requires a non-root user");
  const name = stagingName(id);
  return directory(
    root,
    async (out) => {
      const base = join(fdPath(out.handle), name);
      if (create) await mkdir(base, { mode: 0o700 });
      return directory(
        name,
        async (stage) => {
          const stat = await stage.handle.stat({ bigint: true });
          check(
            (stat.mode & 0o077n) === 0n &&
              stat.uid === BigInt(process.getuid!()) &&
              stat.dev === (await out.handle.stat({ bigint: true })).dev,
            "staging requires a private directory on the target filesystem",
          );
          const marker = [identity, stage.identity, id].join("/");
          if (create) {
            const owner = await open(
              join(fdPath(stage.handle), "owner"),
              "wx",
              0o600,
            );
            try {
              await owner.writeFile(marker);
              await owner.sync();
            } finally {
              await owner.close();
            }
            await syncDir(stage);
            await syncDir(out);
          } else {
            const valid = await regular(
              stage,
              "owner",
              async (f) =>
                (await f.stat()).size === marker.length &&
                (await f.readFile("utf8")) === marker,
            );
            check(valid, "staging directory belongs to another attempt");
          }
          return use(out, stage);
        },
        out,
      );
    },
    undefined,
    identity,
  );
}

export async function stageSource(
  source: Source,
  root: string,
  identity: string,
  stage: string,
  onChunk?: () => Promise<void>,
): Promise<void> {
  check(!pathsOverlap(source.root, root), "inbox and output roots overlap");
  await sourceFile(source, async (input) => {
    await withStage(
      root,
      identity,
      stage,
      async (_, dir) => {
        const output = await open(
          join(fdPath(dir.handle), sourceName),
          "wx",
          0o600,
        );
        try {
          const hash = createHash("sha256");
          const buffer = Buffer.alloc(1024 * 1024);
          const size = (await input.stat()).size;
          for (let offset = 0; offset < size;) {
            const { bytesRead } = await input.read(
              buffer,
              0,
              Math.min(size - offset, buffer.length),
              offset,
            );
            check(bytesRead > 0, "inbox file was truncated");
            const bytes = buffer.subarray(0, bytesRead);
            hash.update(bytes);
            await output.writeFile(bytes);
            offset += bytesRead;
            await onChunk?.();
          }
          check(
            hash.digest("hex") === source.sha256,
            "inbox content changed before staging",
          );
          await output.sync();
        } finally {
          await output.close();
        }
        await syncDir(dir);
      },
      true,
    );
  });
}

export async function rewriteStage(
  root: string,
  identity: string,
  stage: string,
  sourceSha: string,
  document: ComicInfoDocument,
  onRewrite?: () => Promise<void>,
): Promise<string> {
  return withStage(root, identity, stage, async (_, dir) => {
    const base = fdPath(dir.handle);
    return regular(dir, sourceName, async (source) => {
      await verifyHash(source, sourceSha);
      // A crash between the writer's link and the SQL checkpoint leaves an
      // unacknowledged part. Never adopt or overwrite it. Retry on a fresh stage.
      try {
        await lstat(join(base, readyName));
        throw Object.assign(new Error("unacknowledged ready part"), {
          code: "EEXIST",
        });
      } catch (err) {
        if (!isCode(err, "ENOENT")) throw err;
      }
      const result = await writeCbzWithComicInfo({
        sourcePath: join(base, sourceName),
        destinationPath: join(base, readyName),
        pinned: { source, directory: dir.handle, onRewrite },
        document,
      });
      await syncDir(dir);
      return result.sha256;
    });
  });
}

export async function verifyStage(
  root: string,
  identity: string,
  stage: string,
  sha: string,
): Promise<void> {
  await withStage(root, identity, stage, async (_, dir) => {
    await regular(dir, readyName, async (file) => {
      await verifyHash(file, sha);
      const checkup = await inspectHandle(file, readyName, {
        verifyContents: true,
      });
      check(
        checkup.valid &&
          checkup.contentsVerified &&
          checkup.comicInfo.status === "parsed",
        "invalid staged output",
      );
    });
  });
}

interface PublicationHooks {
  beforeLink: () => Promise<void>;
  linkAttempted: () => void;
}

// Node's rename replaces an existing destination. Link the verified inode into the same
// filesystem instead, atomically failing on EEXIST. Keep the private name until the DB
// commit so recovery can distinguish a lost acknowledgment from a missing publication.
async function publish(
  out: Directory,
  dir: Directory,
  part: string,
  sha: string,
  name: string,
  hooks?: PublicationHooks,
) {
  await regular(dir, part, async (file) => {
    await verifyHash(file, sha);
    await hooks?.beforeLink();
    await present(out);
    await present(dir);
    hooks?.linkAttempted();
    await link(join(fdPath(dir.handle), part), join(fdPath(out.handle), name));
    await syncDir(out);
    check(
      identityOf(
        await lstat(join(fdPath(out.handle), name), { bigint: true }),
      ) === identityOf(await file.stat({ bigint: true })),
      "published file is not the verified inode",
    );
  });
}

// Until the receipt commits, the private ready name and a published name
// must identify the same inode. Equal bytes alone could be a racing writer.
export async function publicationState(
  root: string,
  identity: string,
  stage: string,
  sha: string,
  name: string,
): Promise<"missing" | "foreign" | "published"> {
  validateName(name);
  return withStage(root, identity, stage, async (out, dir) => {
    let target: BigIntStats;
    try {
      target = await lstat(join(fdPath(out.handle), name), { bigint: true });
    } catch (error) {
      if (isCode(error, "ENOENT")) return "missing";
      throw error;
    }
    const ready = await lstat(join(fdPath(dir.handle), readyName), {
      bigint: true,
    });
    check(ready.isFile(), "expected staged file");
    if (!target.isFile() || identityOf(target) !== identityOf(ready))
      return "foreign";
    await regular(out, name, (file) => verifyHash(file, sha));
    await syncDir(out);
    return "published";
  });
}

export async function publishStage(
  root: string,
  identity: string,
  stage: string,
  sha: string,
  name: string,
  hooks?: PublicationHooks,
): Promise<void> {
  validateName(name);
  await withStage(root, identity, stage, (out, dir) =>
    publish(out, dir, readyName, sha, name, hooks),
  );
}

export async function cleanupStage(
  root: string,
  identity: string,
  stage: string,
): Promise<void> {
  const name = stagingName(stage);
  // A second cleanup after a crash is harmless. Only absence of the staging
  // directory itself counts as clean. An unavailable output mount still fails.
  const exists = await directory(
    root,
    async (out) => {
      try {
        await lstat(join(fdPath(out.handle), name));
        return true;
      } catch (error) {
        if (isCode(error, "ENOENT")) return false;
        throw error;
      }
    },
    undefined,
    identity,
  );
  if (!exists) return;
  // Do not traverse any subdirectory, delete unknown entries or touch the final path.
  let expected: string | undefined;
  await withStage(root, identity, stage, async (_, dir) => {
    expected = dir.identity;
    const owned = [readyName, "rewrite.part", sourceName, "owner"];
    check(
      (await readdir(fdPath(dir.handle))).every((file) => owned.includes(file)),
      "unexpected contents in staging directory",
    );
    for (const file of owned) {
      try {
        await unlink(join(fdPath(dir.handle), file));
      } catch (error) {
        if (!isCode(error, "ENOENT")) throw error;
      }
    }
    await syncDir(dir);
  });
  await directory(
    root,
    async (out) => {
      const path = join(fdPath(out.handle), name);
      check(
        identityOf(await lstat(path, { bigint: true })) === expected,
        "staging directory changed during cleanup",
      );
      await rmdir(path);
      await syncDir(out);
    },
    undefined,
    identity,
  );
}

export async function quarantineSource(
  source: Source,
  root: string,
  identity: string,
  jobId: string,
): Promise<void> {
  validateId(jobId);
  const name = ".manga-quarantine-" + jobId + ".bin";
  const hash = () =>
    directory(root, (d) => hashAt(d, name), undefined, identity);
  // A killed quarantine copy can be found again by the durable job ID.
  const stage = jobId;
  const existing = await hash();
  if (existing !== null) {
    check(existing === source.sha256, "quarantine collision");
    await cleanupStage(root, identity, stage);
    return;
  }
  await cleanupStage(root, identity, stage);
  try {
    await stageSource(source, root, identity, stage);
    await withStage(root, identity, stage, (out, dir) =>
      publish(out, dir, sourceName, source.sha256, name),
    );
  } catch (error) {
    if (!isCode(error, "EEXIST") || (await hash()) !== source.sha256)
      throw error;
  } finally {
    await cleanupStage(root, identity, stage).catch(() => {});
  }
}
