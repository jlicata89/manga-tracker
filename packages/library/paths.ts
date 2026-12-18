import { isAbsolute, resolve, sep } from "node:path";

// Pure path helpers for the library scanner: ordering for checkpoints, root overlap checks and name filters. They do
// not touch the filesystem or the database.

/**
 * Orders relative paths, given as segment arrays, the way a depth-first walk with sorted directory listings visits
 * them: segment by segment in UTF-16 code-unit order, a directory before everything inside it. A checkpoint is the
 * last path processed, so "everything up to the checkpoint" is a prefix of the walk.
 */
export function compareSegments(
  a: readonly string[],
  b: readonly string[],
): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

/** Whether a directory's whole subtree was already processed, i.e. it lies entirely before the checkpoint. */
export function directoryBeforeCheckpoint(
  directory: readonly string[],
  checkpoint: readonly string[] | undefined,
): boolean {
  if (!checkpoint) return false;
  const isPrefix =
    directory.length <= checkpoint.length &&
    directory.every((segment, i) => segment === checkpoint[i]);
  return !isPrefix && compareSegments(directory, checkpoint) < 0;
}

/** Whether a relative path (in "/" form) lies under any of the given directory prefixes (also in "/" form). */
export function underAnyPrefix(
  relativePath: string,
  prefixes: readonly string[],
): boolean {
  return prefixes.some(
    (prefix) =>
      relativePath === prefix || relativePath.startsWith(prefix + "/"),
  );
}

/** Whether `path` names a CBZ archive scanners should index. Hidden files are left out. */
export function isCbzName(name: string): boolean {
  return !name.startsWith(".") && name.toLowerCase().endsWith(".cbz");
}

/**
 * Directory names never descended into: hidden directories (including the ComicInfo writer's `.comicinfo-staging-…`)
 * and the recycle bins and thumbnail stores of common NAS systems and Windows.
 */
export const DEFAULT_EXCLUDED_NAMES = [
  "@eaDir",
  "#recycle",
  "#snapshot",
  "$RECYCLE.BIN",
  "System Volume Information",
  "lost+found",
] as const;

export function isExcludedDirectory(
  name: string,
  extra: readonly string[] = [],
): boolean {
  return (
    name.startsWith(".") ||
    (DEFAULT_EXCLUDED_NAMES as readonly string[]).includes(name) ||
    extra.includes(name)
  );
}

const caseInsensitive = process.platform === "win32";

/** A comparable form of an absolute path: resolved, with a trailing separator, case-folded where the OS ignores case. */
function comparable(path: string): string {
  const resolved = resolve(path);
  const withSeparator = resolved.endsWith(sep) ? resolved : resolved + sep;
  return caseInsensitive ? withSeparator.toLowerCase() : withSeparator;
}

/** Whether two directories are the same or one contains the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const x = comparable(a);
  const y = comparable(b);
  return x.startsWith(y) || y.startsWith(x);
}

export class RootConfigurationError extends Error {}

/** Validates a root label and path in isolation (absolute, no control characters); overlap needs the other roots. */
export function validateRootInput(label: string, path: string) {
  if (label.trim() === "" || label.length > 100)
    throw new RootConfigurationError("a root label must be 1-100 characters");
  if (!isAbsolute(path))
    throw new RootConfigurationError(`'${path}' is not an absolute path`);
  if (/[\u0000-\u001f]/.test(path))
    throw new RootConfigurationError("a root path has a control character");
}
