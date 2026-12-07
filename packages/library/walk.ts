import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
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
// are reported and never followed, so a walk cannot leave its root or loop. Every file before it is reported is checked
// to resolve, by its real path, to the same object inside the root, so a parent replaced by a link after it was listed
// cannot bring outside files into the index. A directory is opened once (O_NOFOLLOW), checked to be the directory
// lstat saw at a real path inside the root, and listed through that open handle (/proc/self/fd), so swapping an
// ancestor between the check and the listing cannot redirect the listing. Where /proc is unavailable the walk refuses
// to run (ListingUnsupportedError) unless the caller opts into a by-path listing that narrows but does not close that
// race; only the Windows unit tests do. Given the root the caller verified, the walk refuses a root that is no longer
// that directory before listing anything. Only directory listings and lstat results are held in memory.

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

/** This host cannot list a directory through a verified handle, so a walk could not guarantee containment. */
export class ListingUnsupportedError extends Error {
  constructor() {
    super(
      "this host cannot list directories through a verified handle (/proc/self/fd, Linux); run scans in the Linux container",
    );
  }
}

/** The root the caller verified: its real path, device and inode. */
export interface VerifiedRoot {
  real: string;
  dev: bigint;
  ino: bigint;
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
  /** The root as the caller verified it; a root that is no longer this directory is refused before any listing. */
  expectedRoot?: VerifiedRoot;
  /**
   * Lists by path, with checks before and after, where a verified handle listing is unavailable. That leaves a race
   * an ancestor swap can win, so only tests on hosts without /proc set it; scans never do.
   */
  allowPathListing?: boolean;
  /** Test seam: runs after a directory is verified and before it is listed. */
  beforeList?: (relativePath: string) => Promise<void>;
  /** Test seam: runs after a directory is listed, before the listing is checked and used. */
  afterList?: (relativePath: string) => Promise<void>;
}

const LINK = new Set(["ELOOP", "EMLINK"]);

/** Whether an open directory can be listed through its handle (/proc/self/fd), which Linux provides. */
export async function canListByHandle(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    await readlink("/proc/self/exe");
    return true;
  } catch {
    return false;
  }
}

type Listing =
  | { kind: "listed"; entries: Entry[]; undecodable: number }
  | { kind: "symlink" }
  | { kind: "outside" }
  | { kind: "replaced" };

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
  if (options.expectedRoot && rootReal !== options.expectedRoot.real)
    throw new RootUnavailableError(
      "REPLACED",
      "the root no longer resolves to the directory the scan verified",
    );
  const byHandle = await canListByHandle();
  if (!byHandle && !options.allowPathListing)
    throw new ListingUnsupportedError();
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

  /** Lists the directory `seen` (from lstat) at `path`, only if it is that directory and lies inside the root. */
  const listVerified = async (
    path: string,
    relativePath: string,
    seen: BigIntStats,
  ): Promise<Listing> => {
    if (!byHandle) {
      if (!(await contained(path, seen))) return { kind: "outside" };
      await options.beforeList?.(relativePath);
      const listing = await list(path);
      await options.afterList?.(relativePath);
      if (!(await contained(path, seen))) return { kind: "outside" };
      return { kind: "listed", ...listing };
    }
    let handle;
    try {
      handle = await open(
        path,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
    } catch (error) {
      if (LINK.has(codeOf(error))) return { kind: "symlink" };
      throw error;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isDirectory() ||
        opened.dev !== seen.dev ||
        opened.ino !== seen.ino
      )
        return { kind: "replaced" };
      // The kernel resolves this link straight to the open directory, never by name, so the listing below reads
      // the directory verified here whatever happens to its ancestors meanwhile.
      const fdPath = `/proc/self/fd/${handle.fd}`;
      if (!isInside(await readlink(fdPath), rootReal))
        return { kind: "outside" };
      await options.beforeList?.(relativePath);
      const listing = await list(fdPath);
      await options.afterList?.(relativePath);
      // Moved out of the root while it was listed: its contents are no longer part of the library.
      if (!isInside(await readlink(fdPath), rootReal))
        return { kind: "outside" };
      return { kind: "listed", ...listing };
    } finally {
      await handle.close();
    }
  };

  const stack: Frame[] = [];
  try {
    const rootSeen = await lstat(rootReal, { bigint: true });
    // The listing below is tied to this identity, so checking it here ties the walk to the root the caller verified.
    if (
      options.expectedRoot &&
      (rootSeen.dev !== options.expectedRoot.dev ||
        rootSeen.ino !== options.expectedRoot.ino)
    )
      throw new RootUnavailableError(
        "REPLACED",
        "the root was replaced after the scan verified it",
      );
    const listing = await listVerified(rootReal, "", rootSeen);
    if (listing.kind !== "listed")
      throw new RootUnavailableError(
        "REPLACED",
        "the root was replaced while it was being listed",
      );
    for (let i = 0; i < listing.undecodable; i++)
      yield { kind: "undecodable", parent: "" };
    stack.push({ segments: [], entries: listing.entries, index: 0 });
  } catch (error) {
    if (error instanceof RootUnavailableError) throw error;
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
    const absolutePath = join(rootReal, ...segments);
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
        const listing = await listVerified(absolutePath, relativePath, before);
        if (listing.kind === "symlink") {
          yield { kind: "symlink", relativePath };
          continue;
        }
        if (listing.kind === "outside") {
          yield { kind: "outside", relativePath };
          continue;
        }
        const after = await lstat(absolutePath, { bigint: true });
        if (
          listing.kind === "replaced" ||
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
        for (let i = 0; i < listing.undecodable; i++)
          yield { kind: "undecodable", parent: relativePath };
        stack.push({ segments, entries: listing.entries, index: 0 });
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
