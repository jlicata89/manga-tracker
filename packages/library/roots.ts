import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pool, transaction } from "../db/index.ts";
import {
  RootConfigurationError,
  pathsOverlap,
  validateRootInput,
} from "./paths.ts";

export interface LibraryRoot {
  id: string;
  label: string;
  path: string;
  kind: "library" | "inbox";
  enabled: boolean;
  missingGraceHours: number;
  excludedNames: string[];
  lastCompletedScanAt: Date | null;
  lastUnavailableAt: Date | null;
}

const SELECT = `SELECT id, label, path, kind, enabled, extract(epoch FROM missing_grace)::float8 / 3600 AS "missingGraceHours",
  excluded_names AS "excludedNames", last_completed_scan_at AS "lastCompletedScanAt",
  last_unavailable_at AS "lastUnavailableAt" FROM library_roots`;

export async function listRoots(): Promise<LibraryRoot[]> {
  return (await pool.query(SELECT + " ORDER BY label")).rows;
}

export async function findRoot(
  label: string,
): Promise<LibraryRoot | undefined> {
  return (await pool.query(SELECT + " WHERE label = $1", [label])).rows[0];
}

/**
 * Adds a library or inbox root. The directory must exist. Roots may not overlap (one inside another, or the same
 * directory through a link), because a file seen through two roots would be indexed twice and an importer writing
 * into an overlapping root could loop over its own output.
 */
export async function addRoot(input: {
  label: string;
  path: string;
  kind?: "library" | "inbox";
  missingGraceHours?: number;
  excludedNames?: string[];
}): Promise<LibraryRoot> {
  validateRootInput(input.label, input.path);
  const path = resolve(input.path);
  const grace = input.missingGraceHours ?? 24;
  if (!Number.isFinite(grace) || grace < 0)
    throw new RootConfigurationError(
      "the grace period must be 0 or more hours",
    );
  let real: string;
  try {
    real = await realpath(path);
    if (!(await stat(real)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new RootConfigurationError(
      `'${path}' does not exist, is not a directory or cannot be read`,
    );
  }
  try {
    // One registration at a time: the overlap check and the insert share a transaction under an advisory lock, so
    // two concurrent additions of nested paths cannot both pass the check.
    await transaction(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(68017355)");
      for (const other of (
        await c.query("SELECT label, path FROM library_roots")
      ).rows as { label: string; path: string }[]) {
        const otherReal = await realpath(other.path).catch(() => other.path);
        if (pathsOverlap(path, other.path) || pathsOverlap(real, otherReal))
          throw new RootConfigurationError(
            `'${path}' overlaps the root '${other.label}' (${other.path}); roots must not contain each other`,
          );
      }
      await c.query(
        `INSERT INTO library_roots (label, path, kind, missing_grace, excluded_names)
         VALUES ($1, $2, $3, make_interval(secs => $4), $5)`,
        [
          input.label,
          path,
          input.kind ?? "library",
          grace * 3600,
          input.excludedNames ?? [],
        ],
      );
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505")
      throw new RootConfigurationError(
        `a root with the label '${input.label}' or this path already exists`,
      );
    throw error;
  }
  return (await findRoot(input.label))!;
}

export async function setRootEnabled(label: string, enabled: boolean) {
  const result = await pool.query(
    "UPDATE library_roots SET enabled = $2 WHERE label = $1",
    [label, enabled],
  );
  if (result.rowCount === 0)
    throw new RootConfigurationError(`no root is labelled '${label}'`);
}
