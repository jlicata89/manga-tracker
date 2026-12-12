import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  stat,
  type FileHandle,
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
// are reported and never followed, so a walk cannot leave its root or loop.
//
// The walk is anchored to the verified root's open handle, not to the root's path. Each directory is opened once from
// its parent's open handle (/proc/self/fd/N/name with O_NOFOLLOW, which is what openat does), checked to be the
// directory lstat saw, listed through its own handle, and kept open while its entries are visited. A path is therefore
// never resolved again from the top, so replacing or remounting the root, or swapping an ancestor for a link, cannot
// bring another directory's files into the walk. A directory must also still be at its expected path when it is listed
// and when each of its files is reported; if the root itself has moved, the walk stops (RootUnavailableError).
//
// Where /proc is unavailable the walk refuses to run (ListingUnsupportedError) unless the caller opts into a by-path
// walk that narrows but does not close those races; only the Windows unit tests do. Only directory listings, lstat
// results and one open handle per level are held.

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
  /** The verified directory, open. The walk reads through it and leaves it open; without it the walk opens its own. */
  handle?: FileHandle;
}

/** The kernel resolves this link straight to the open object, never by name. */
export const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;

const DIRECTORY_FLAGS =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/**
 * Opens a root and takes its identity from the open handle, so everything read through that handle belongs to the
 * directory verified here. The caller closes the handle. Needs a host where canListByHandle() holds.
 */
export async function openRoot(
  path: string,
): Promise<VerifiedRoot & { handle: FileHandle }> {
  const real = await realpath(path);
  const handle = await open(real, DIRECTORY_FLAGS);
  try {
    const s = await handle.stat({ bigint: true });
    return { real, dev: s.dev, ino: s.ino, handle };
  } catch (error) {
    await handle.close();
    throw error;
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
  /** Where this directory's entries are reached: its open handle, or its path in a by-path walk. */
  base: string;
  /** The directory, held open while its entries are visited (absent in a by-path walk). */
  handle?: FileHandle;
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
   * Walks by path, with checks before and after, where a verified handle listing is unavailable. That leaves races
   * an ancestor or root swap can win, so only tests on hosts without /proc set it; scans never do.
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
  | {
      kind: "listed";
      entries: Entry[];
      undecodable: number;
      handle?: FileHandle;
    }
  | { kind: "symlink" }
  | { kind: "outside" }
  | { kind: "moved" }
  | { kind: "replaced" };

export async function* walkLibrary(
  root: string,
  options: WalkOptions = {},
): AsyncGenerator<WalkEvent> {
  const { expectedRoot } = options;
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
  if (expectedRoot && rootReal !== expectedRoot.real)
    throw new RootUnavailableError(
      "REPLACED",
      "the root no longer resolves to the directory the scan verified",
    );
  const byHandle = await canListByHandle();
  if (!byHandle && !options.allowPathListing)
    throw new ListingUnsupportedError();

  let rootHandle: FileHandle | undefined;
  const stack: Frame[] = [];

  /** By-path walk only: whether `path` resolves to the object `seen` at a real path inside the root. */
  const contained = async (path: string, seen: BigIntStats) => {
    const real = await realpath(path);
    const target = await stat(real, { bigint: true });
    return (
      isInside(real, rootReal) &&
      target.dev === seen.dev &&
      target.ino === seen.ino
    );
  };

  /**
   * Where an open directory of this walk is now: "here" at its expected path, "moved" elsewhere inside the root, or
   * "outside" it. If it is the root that moved, nothing more can be said about any path and the walk stops.
   */
  const locate = async (
    handle: FileHandle,
    segments: readonly string[],
  ): Promise<"here" | "moved" | "outside"> => {
    const path = await readlink(fdPath(handle));
    if (path === join(rootReal, ...segments)) return "here";
    if (!rootHandle || (await readlink(fdPath(rootHandle))) !== rootReal)
      throw new RootUnavailableError(
        "REPLACED",
        "the root was moved or replaced while it was being walked",
      );
    return isInside(path, rootReal) ? "moved" : "outside";
  };

  /** Lists the directory `seen` (from lstat) at `path`, only if it is that directory at its expected place. */
  const listVerified = async (
    path: string,
    segments: readonly string[],
    seen: BigIntStats,
  ): Promise<Listing> => {
    const relativePath = segments.join("/");
    if (!byHandle) {
      if (!(await contained(path, seen))) return { kind: "outside" };
      await options.beforeList?.(relativePath);
      const listing = await list(path);
      await options.afterList?.(relativePath);
      if (!(await contained(path, seen))) return { kind: "outside" };
      return { kind: "listed", ...listing };
    }
    let handle: FileHandle;
    try {
      handle = await open(path, DIRECTORY_FLAGS);
    } catch (error) {
      if (LINK.has(codeOf(error))) return { kind: "symlink" };
      throw error;
    }
    let keep = false;
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isDirectory() ||
        opened.dev !== seen.dev ||
        opened.ino !== seen.ino
      )
        return { kind: "replaced" };
      const before = await locate(handle, segments);
      if (before !== "here") return { kind: before };
      await options.beforeList?.(relativePath);
      const listing = await list(fdPath(handle));
      await options.afterList?.(relativePath);
      // Moved while it was listed: its contents are no longer at the paths they would be reported under.
      const after = await locate(handle, segments);
      if (after !== "here") return { kind: after };
      keep = true;
      return { kind: "listed", ...listing, handle };
    } finally {
      if (!keep) await handle.close();
    }
  };

  try {
    try {
      let rootPath = rootReal;
      if (byHandle) {
        rootHandle = expectedRoot?.handle ?? (await openRoot(rootReal)).handle;
        rootPath = fdPath(rootHandle);
      }
      // Both the directory at the root's path now and, through its handle, the one the walk will read must be the
      // root the caller verified.
      const current = await lstat(rootReal, { bigint: true });
      const opened = rootHandle
        ? await rootHandle.stat({ bigint: true })
        : current;
      const expected = expectedRoot ?? opened;
      for (const s of [current, opened])
        if (s.dev !== expected.dev || s.ino !== expected.ino)
          throw new RootUnavailableError(
            "REPLACED",
            "the root was replaced after the scan verified it",
          );
      // "." because the handle's /proc entry is itself a link, which O_NOFOLLOW would refuse.
      const listing = await listVerified(
        byHandle ? rootPath + "/." : rootPath,
        [],
        opened,
      );
      if (listing.kind !== "listed")
        throw new RootUnavailableError(
          "REPLACED",
          "the root was replaced while it was being listed",
        );
      stack.push({
        segments: [],
        entries: listing.entries,
        index: 0,
        base: listing.handle ? fdPath(listing.handle) : rootReal,
        handle: listing.handle,
      });
      for (let i = 0; i < listing.undecodable; i++)
        yield { kind: "undecodable", parent: "" };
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
        await frame.handle?.close();
        continue;
      }
      const entry = frame.entries[frame.index++];
      const segments = [...frame.segments, entry.name];
      const relativePath = segments.join("/");
      /** The entry, reached from its parent's open handle. */
      const entryPath = join(frame.base, entry.name);
      let type = entry.type;
      if (type === "unknown") {
        // Some filesystems do not report entry types in directory listings.
        try {
          const s = await lstat(entryPath);
          type = s.isSymbolicLink()
            ? "symlink"
            : s.isDirectory()
              ? "directory"
              : s.isFile()
                ? "file"
                : "other";
        } catch (error) {
          yield skippedOrStop(error, relativePath, "read");
          continue;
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
        let listing: Listing;
        try {
          const before = await lstat(entryPath, { bigint: true });
          if (before.isSymbolicLink()) listing = { kind: "symlink" };
          else if (!before.isDirectory()) continue;
          else listing = await listVerified(entryPath, segments, before);
          if (listing.kind === "listed") {
            let same = false;
            try {
              const after = await lstat(entryPath, { bigint: true });
              same =
                after.isDirectory() &&
                after.dev === before.dev &&
                after.ino === before.ino;
            } finally {
              if (!same) await listing.handle?.close();
            }
            if (!same) listing = { kind: "replaced" };
          }
        } catch (error) {
          yield skippedOrStop(error, relativePath, "list");
          continue;
        }
        if (listing.kind === "listed") {
          stack.push({
            segments,
            entries: listing.entries,
            index: 0,
            base: listing.handle ? fdPath(listing.handle) : entryPath,
            handle: listing.handle,
          });
          for (let i = 0; i < listing.undecodable; i++)
            yield { kind: "undecodable", parent: relativePath };
        } else if (listing.kind === "symlink" || listing.kind === "outside")
          yield { kind: listing.kind, relativePath };
        else
          yield {
            kind: "skipped",
            relativePath,
            reason: "vanished",
            code: listing.kind === "moved" ? "MOVED" : "REPLACED",
          };
        continue;
      }
      if (type !== "file" || !isCbzName(entry.name)) continue;
      if (options.after && compareSegments(segments, options.after) <= 0)
        continue;
      let fileStat: BigIntStats;
      let place: "here" | "moved" | "outside" = "here";
      try {
        fileStat = await lstat(entryPath, { bigint: true });
        if (fileStat.isFile())
          // An entry of a directory that is still in its place is inside the root; no need to resolve its path.
          place = frame.handle
            ? await locate(frame.handle, frame.segments)
            : (await contained(entryPath, fileStat))
              ? "here"
              : "outside";
      } catch (error) {
        yield skippedOrStop(error, relativePath, "stat");
        continue;
      }
      if (fileStat.isSymbolicLink()) {
        yield { kind: "symlink", relativePath };
        continue;
      }
      if (!fileStat.isFile()) continue;
      if (place === "outside") {
        yield { kind: "outside", relativePath };
        continue;
      }
      if (place === "moved") {
        yield {
          kind: "skipped",
          relativePath,
          reason: "vanished",
          code: "MOVED",
        };
        continue;
      }
      yield {
        kind: "file",
        segments,
        relativePath,
        absolutePath: join(rootReal, ...segments),
        stat: fileStat,
      };
    }
  } finally {
    for (const frame of stack) await frame.handle?.close();
    if (rootHandle && rootHandle !== expectedRoot?.handle)
      await rootHandle.close();
  }
}

/** The event for an entry that could not be read; an error that may mean a failing share stops the walk instead. */
function skippedOrStop(
  error: unknown,
  relativePath: string,
  action: "read" | "list" | "stat",
): WalkEvent {
  if (error instanceof RootUnavailableError) throw error;
  const code = codeOf(error);
  if (PERMISSION.has(code) || VANISHED.has(code))
    return {
      kind: "skipped",
      relativePath,
      reason: PERMISSION.has(code) ? "permission" : "vanished",
      code,
    };
  throw new WalkInterruptedError(
    code,
    `cannot ${action} '${relativePath}' (${code})`,
  );
}
