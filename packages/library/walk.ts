import type { BigIntStats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  compareSegments,
  directoryBeforeCheckpoint,
  isCbzName,
  isExcludedDirectory,
} from "./paths.ts";
import { isInside } from "./read.ts";

// A read-only, depth-first walk of one library root. Directory listings are sorted, so CBZ files come out in a fixed
// order (see compareSegments) and a scan can resume after its last checkpoint. Symbolic links (and Windows junctions)
// are reported and never followed, so a walk cannot leave its root or loop. Every directory before it is listed and
// every file before it is reported is checked to resolve, by its real path, to the same object inside the root, so a
// parent replaced by a link after it was listed cannot bring outside files into the index. Only directory listings
// and lstat results are held in memory, never the whole tree.

export type WalkEvent =
  | {
      kind: "file";
      segments: string[];
      relativePath: string;
      absolutePath: string;
      stat: BigIntStats;
    }
  /** A directory or file that could not be read. Files under it must not be treated as gone. */
  | {
      kind: "skipped";
      relativePath: string;
      reason: "permission" | "vanished";
      code: string;
    }
  | { kind: "symlink"; relativePath: string }
  /** A path that now resolves outside the root (a parent was replaced by a link). It is not reported as a file. */
  | { kind: "outside"; relativePath: string }
  /** A name that is not valid Unicode; it cannot be stored faithfully, so it is reported and left out. */
  | { kind: "undecodable"; parent: string };

/** The root itself cannot be read: offline share, missing mount, permissions. Nothing may be concluded about files. */
export class RootUnavailableError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** An I/O error that is not a simple permission or vanished-entry case (EIO, ESTALE, ENOTCONN...). The walk stops. */
export class WalkInterruptedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const PERMISSION = new Set(["EACCES", "EPERM"]);
const VANISHED = new Set(["ENOENT", "ENOTDIR"]);
const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN";

interface Entry {
  name: string;
  type: "directory" | "file" | "symlink" | "other" | "unknown";
}

interface Frame {
  segments: string[];
  entries: Entry[];
  index: number;
}

// ignoreBOM keeps a leading U+FEFF in a name; the default would strip it and name a different file.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function list(
  absolute: string,
): Promise<{ entries: Entry[]; undecodable: number }> {
  const dirents = await readdir(absolute, {
    withFileTypes: true,
    encoding: "buffer",
  });
  const entries: Entry[] = [];
  let undecodable = 0;
  for (const dirent of dirents) {
    let name: string;
    try {
      name = utf8.decode(dirent.name);
    } catch {
      undecodable++;
      continue;
    }
    entries.push({
      name,
      type: dirent.isSymbolicLink()
        ? "symlink"
        : dirent.isDirectory()
          ? "directory"
          : dirent.isFile()
            ? "file"
            : dirent.isBlockDevice() ||
                dirent.isCharacterDevice() ||
                dirent.isFIFO() ||
                dirent.isSocket()
              ? "other"
              : "unknown",
    });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, undecodable };
}

export interface WalkOptions {
  /** Resume after this path (segments): it and everything before it are not reported again. */
  after?: readonly string[];
  /** Extra directory names to skip, besides hidden and system directories. */
  excludedNames?: readonly string[];
}

export async function* walkLibrary(
  root: string,
  options: WalkOptions = {},
): AsyncGenerator<WalkEvent> {
  let rootStat;
  try {
    rootStat = await stat(root);
  } catch (error) {
    throw new RootUnavailableError(
      codeOf(error),
      `the root cannot be read (${codeOf(error)})`,
    );
  }
  if (!rootStat.isDirectory())
    throw new RootUnavailableError("ENOTDIR", "the root is not a directory");
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch (error) {
    throw new RootUnavailableError(
      codeOf(error),
      `the root cannot be resolved (${codeOf(error)})`,
    );
  }
  /** Whether `path` resolves to the object `seen` (same device and inode) at a real path inside the root. */
  const contained = async (path: string, seen: BigIntStats) => {
    const real = await realpath(path);
    const target = await stat(real, { bigint: true });
    return (
      isInside(real, rootReal) &&
      target.dev === seen.dev &&
      target.ino === seen.ino
    );
  };

  const stack: Frame[] = [];
  try {
    const { entries, undecodable } = await list(root);
    for (let i = 0; i < undecodable; i++)
      yield { kind: "undecodable", parent: "" };
    stack.push({ segments: [], entries, index: 0 });
  } catch (error) {
    throw new RootUnavailableError(
      codeOf(error),
      `the root cannot be listed (${codeOf(error)})`,
    );
  }

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index >= frame.entries.length) {
      stack.pop();
      continue;
    }
    const entry = frame.entries[frame.index++];
    const segments = [...frame.segments, entry.name];
    const relativePath = segments.join("/");
    const absolutePath = join(root, ...segments);
    let type = entry.type;
    if (type === "unknown") {
      // Some filesystems do not report entry types in directory listings.
      try {
        const s = await lstat(absolutePath);
        type = s.isSymbolicLink()
          ? "symlink"
          : s.isDirectory()
            ? "directory"
            : s.isFile()
              ? "file"
              : "other";
      } catch (error) {
        const code = codeOf(error);
        if (PERMISSION.has(code) || VANISHED.has(code)) {
          yield {
            kind: "skipped",
            relativePath,
            reason: PERMISSION.has(code) ? "permission" : "vanished",
            code,
          };
          continue;
        }
        throw new WalkInterruptedError(
          code,
          `cannot read '${relativePath}' (${code})`,
        );
      }
    }

    if (type === "symlink") {
      yield { kind: "symlink", relativePath };
      continue;
    }
    if (type === "directory") {
      if (isExcludedDirectory(entry.name, options.excludedNames)) continue;
      if (directoryBeforeCheckpoint(segments, options.after)) continue;
      // The listing's entry type may be stale: the directory could have been replaced by a link since. Check it
      // with lstat before listing and again after, and refuse it unless it is the same real directory both times.
      try {
        const before = await lstat(absolutePath, { bigint: true });
        if (before.isSymbolicLink()) {
          yield { kind: "symlink", relativePath };
          continue;
        }
        if (!before.isDirectory()) continue;
        if (!(await contained(absolutePath, before))) {
          yield { kind: "outside", relativePath };
          continue;
        }
        const { entries, undecodable } = await list(absolutePath);
        const after = await lstat(absolutePath, { bigint: true });
        if (
          !after.isDirectory() ||
          after.dev !== before.dev ||
          after.ino !== before.ino
        ) {
          yield {
            kind: "skipped",
            relativePath,
            reason: "vanished",
            code: "REPLACED",
          };
          continue;
        }
        for (let i = 0; i < undecodable; i++)
          yield { kind: "undecodable", parent: relativePath };
        stack.push({ segments, entries, index: 0 });
      } catch (error) {
        const code = codeOf(error);
        if (PERMISSION.has(code) || VANISHED.has(code)) {
          yield {
            kind: "skipped",
            relativePath,
            reason: PERMISSION.has(code) ? "permission" : "vanished",
            code,
          };
          continue;
        }
        throw new WalkInterruptedError(
          code,
          `cannot list '${relativePath}' (${code})`,
        );
      }
      continue;
    }
    if (type !== "file" || !isCbzName(entry.name)) continue;
    if (options.after && compareSegments(segments, options.after) <= 0)
      continue;
    let fileStat: BigIntStats;
    let inside: boolean;
    try {
      fileStat = await lstat(absolutePath, { bigint: true });
      inside = fileStat.isFile() && (await contained(absolutePath, fileStat));
    } catch (error) {
      const code = codeOf(error);
      if (PERMISSION.has(code) || VANISHED.has(code)) {
        yield {
          kind: "skipped",
          relativePath,
          reason: PERMISSION.has(code) ? "permission" : "vanished",
          code,
        };
        continue;
      }
      throw new WalkInterruptedError(
        code,
        `cannot stat '${relativePath}' (${code})`,
      );
    }
    if (fileStat.isSymbolicLink()) {
      yield { kind: "symlink", relativePath };
      continue;
    }
    if (!fileStat.isFile()) continue;
    if (!inside) {
      yield { kind: "outside", relativePath };
      continue;
    }
    yield {
      kind: "file",
      segments,
      relativePath,
      absolutePath,
      stat: fileStat,
    };
  }
}
