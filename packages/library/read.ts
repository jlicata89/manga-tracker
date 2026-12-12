import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import {
  open,
  readlink,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Opening library files for reading: once, without following a final link, and only if the opened file is the one
// the walk saw and still lies inside the root. The hash and the inspection then read that same handle, so a file
// swapped for a link (or a parent directory swapped for one) between the walk and the read is never read.

const PERMISSION = new Set(["EACCES", "EPERM"]);
const VANISHED = new Set(["ENOENT", "ENOTDIR"]);
const LINK = new Set(["ELOOP", "EMLINK"]);

export type ReadFailure =
  /** Permission denied: the file is recorded as unreadable and retried next scan. */
  | "permission"
  /** The file is gone. */
  | "vanished"
  /** The path is now a link, or the opened file is not the one the walk saw. */
  | "replaced"
  /** Any other I/O error (EIO, ESTALE, ENOTCONN, ...): the share may be failing, so the scan must stop. */
  | "fatal";

const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN";

export function classifyReadError(error: unknown): ReadFailure {
  const code = codeOf(error);
  if (PERMISSION.has(code)) return "permission";
  if (VANISHED.has(code)) return "vanished";
  if (LINK.has(code)) return "replaced";
  return "fatal";
}

const caseInsensitive = process.platform === "win32";
const fold = (p: string) => (caseInsensitive ? p.toLowerCase() : p);

export function isInside(path: string, root: string): boolean {
  const p = fold(path);
  const r = fold(root.endsWith(sep) ? root.slice(0, -1) : root);
  return p === r || p.startsWith(r + sep);
}

/** The path an open handle actually refers to: /proc on Linux (authoritative), otherwise a checked realpath. */
async function handlePath(
  handle: FileHandle,
  path: string,
  identity: BigIntStats,
): Promise<string | undefined> {
  try {
    return await readlink(`/proc/self/fd/${handle.fd}`);
  } catch {
    const real = await realpath(path);
    const s = await stat(real, { bigint: true });
    return s.dev === identity.dev && s.ino === identity.ino ? real : undefined;
  }
}

export type OpenResult =
  | { handle: FileHandle; stat: BigIntStats }
  | { failure: ReadFailure; code: string };

/**
 * Opens a file the walk reported, refusing it unless it is a regular file with the device and inode the walk saw and
 * its real path is inside `rootReal`. O_NOFOLLOW refuses a final link where the platform supports it.
 */
export async function openContained(
  absolutePath: string,
  rootReal: string,
  walked: BigIntStats,
): Promise<OpenResult> {
  let handle: FileHandle;
  try {
    handle = await open(
      absolutePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    return { failure: classifyReadError(error), code: codeOf(error) };
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== walked.dev ||
      opened.ino !== walked.ino
    ) {
      await handle.close();
      return { failure: "replaced", code: "IDENTITY" };
    }
    const real = await handlePath(handle, absolutePath, opened);
    if (real === undefined || !isInside(real, rootReal)) {
      await handle.close();
      return { failure: "replaced", code: "OUTSIDE_ROOT" };
    }
    return { handle, stat: opened };
  } catch (error) {
    await handle.close();
    return { failure: classifyReadError(error), code: codeOf(error) };
  }
}

/**
 * SHA-256 of an open file from its start, in 1 MiB reads, optionally throttled to `bytesPerSecond`. `signal` is called
 * before each read and during throttle waits; it throws to stop the hash.
 */
export async function sha256Handle(
  handle: FileHandle,
  options: { bytesPerSecond?: number; signal?: () => void } = {},
): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  const started = Date.now();
  let position = 0;
  for (;;) {
    options.signal?.();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
    if (options.bytesPerSecond && options.bytesPerSecond > 0) {
      const due = started + (position / options.bytesPerSecond) * 1000;
      // Wait in short steps so a stop request is noticed within about 100 ms, however slow the throttle.
      for (let wait = due - Date.now(); wait > 0; wait = due - Date.now()) {
        await sleep(Math.min(wait, 100));
        options.signal?.();
      }
    }
  }
  return hash.digest("hex");
}
