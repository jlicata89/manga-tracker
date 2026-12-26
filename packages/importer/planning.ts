import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { PoolClient } from "pg";
import {
  mergeComicInfo,
  serializeComicInfo,
  type ComicInfoDocument,
  type ComicInfoProposal,
  type FieldName,
} from "../comicinfo/index.ts";
import { pathsOverlap } from "../library/paths.ts";
import { importMatch, MatchingError } from "../matching/service.ts";
import {
  FileSafetyError,
  inspectSource,
  outputHash,
  rootIdentity,
  validateName,
} from "./files.ts";
import { ImportError, type Job, type Collision } from "./journal.ts";

export const writesEnabled = () => process.env.IMPORT_WRITE_ENABLED === "true";
export const automaticEnabled = () =>
  writesEnabled() && process.env.IMPORT_AUTO_APPROVE === "true";

export function sourceOf(j: Job) {
  if (!j.source_sha256) throw new ImportError(409, "source_unreadable");
  return {
    root: j.source_root,
    relative: j.relative_path,
    sha256: j.source_sha256,
  };
}

// Operators supply absolute mount roots, never HTTP clients. Refuse offline or
// overlapping scanner roots, including an alias of the output mount.
export async function destination(c: PoolClient, quarantine = false) {
  const root = quarantine
    ? process.env.IMPORT_QUARANTINE_ROOT
    : process.env.IMPORT_OUTPUT_ROOT;
  const other = quarantine
    ? process.env.IMPORT_OUTPUT_ROOT
    : process.env.IMPORT_QUARANTINE_ROOT;
  if (!root || !isAbsolute(root) || resolve(root) !== root)
    throw new ImportError(409, "output_not_configured");
  // Coordinate with addRoot so a new registration cannot overlap a write.
  await c.query("SELECT pg_advisory_xact_lock_shared(68017355)");
  const identity = await rootIdentity(root);
  const output = await stat(root, { bigint: true });
  const roots = (
    await c.query<{ path: string }>("SELECT path FROM library_roots")
  ).rows.map((r) => r.path);
  if (other) roots.push(other);
  for (const path of roots) {
    if (!isAbsolute(path) || pathsOverlap(root, path))
      throw new ImportError(409, "overlapping_roots");
    const real = await realpath(path);
    const info = await stat(real, { bigint: true });
    if (
      pathsOverlap(root, real) ||
      (info.ino === output.ino && info.dev === output.dev)
    )
      throw new ImportError(409, "overlapping_roots");
  }
  return { root, identity };
}

export async function currentSource(c: PoolClient, j: Job) {
  const current = await c.query(
    `SELECT 1 FROM library_files f JOIN library_roots r ON f.root_id=r.id
 WHERE f.id=$1 AND r.kind='inbox' AND r.enabled AND r.path=$2 AND f.relative_path=$3 AND f.sha256=$4
 AND f.reconciled AND f.archive_status='valid' AND f.unseen_since IS NULL AND f.missing_since IS NULL
 AND f.size_bytes=$5 AND f.mtime_ns=$6 FOR SHARE OF f,r`,
    [
      j.file_id,
      j.source_root,
      j.relative_path,
      j.source_sha256,
      j.size_bytes,
      j.mtime_ns,
    ],
  );
  if (!current.rowCount) throw new ImportError(409, "stale_source");
}

export function renderName(values: Record<string, string>) {
  const template =
    process.env.IMPORT_NAME_TEMPLATE ?? "{series} - {number} [{format}].cbz";
  const token = /\{([^{}]+)\}/g;
  if (/[{}]/.test(template.replace(token, "")))
    throw new ImportError(409, "invalid_template");
  const name = template.replace(token, (_, field: string) => {
    if (!Object.hasOwn(values, field))
      throw new ImportError(409, "invalid_template");
    // Preserve the title in metadata. Render only non-portable punctuation as
    // its Unicode fullwidth equivalent in filenames. Never accept separators.
    return values[field].replace(/[:<>?"*|]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) + 0xfee0),
    );
  });
  return destinationName(name);
}

function destinationName(name: string) {
  try {
    validateName(name);
  } catch {
    throw new ImportError(409, "invalid_destination_name");
  }
  return name;
}

function xmlProposal(
  existing: ComicInfoDocument,
  match: Awaited<ReturnType<typeof importMatch>>,
  publication: { precision: string; publication: boolean },
) {
  const b = match.chosen!.candidate,
    l = match.locks;
  const proposal: ComicInfoProposal = {
    Series: l.series ?? b.seriesTitle,
    Number: l.number ?? b.numberLabel ?? undefined,
    Title: b.title,
    Publisher: l.publisher ?? b.publisher,
    LanguageISO: l.language ?? b.language,
    Web: b.sourceUrl ?? undefined,
  };
  const replace: FieldName[] = [];
  if (l.series) replace.push("Series");
  if (l.number) replace.push("Number");
  if (l.publisher) replace.push("Publisher");
  if (l.language) replace.push("LanguageISO");
  // Do not assemble a date from incompatible observations or existing fragments.
  if (
    b.releaseDate &&
    publication.publication &&
    existing.fields.Year === undefined &&
    existing.fields.Month === undefined &&
    existing.fields.Day === undefined
  ) {
    const [year, month, day] = b.releaseDate.split("-").map(Number);
    proposal.Year = year;
    if (["day", "month"].includes(publication.precision))
      proposal.Month = month;
    if (publication.precision === "day") proposal.Day = day;
  }
  if (existing.invalid.length || existing.unknown.length)
    throw new ImportError(409, "unrepresentable_comicinfo");
  return mergeComicInfo(existing, proposal, { replace });
}

export function problem(error: unknown): string {
  if (error instanceof ImportError || error instanceof MatchingError)
    return error.code;
  if (error instanceof FileSafetyError) return "unsafe_or_changed_file";
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "23505") return "reservation_conflict";
  if (code && ["57014", "55P03", "40P01", "40001"].includes(code))
    return "database_busy";
  return code && /^E[A-Z0-9_]+$/.test(code) ? code : "import_failed";
}

// A preview carries the exact field diff, release, destination and existing bytes.
// The hash binds the full XML (including fields omitted from the diff), source,
// review revision, root identity and collision decision. No preview creates a file.
export async function plan(
  c: PoolClient,
  j: Job,
  collision: Collision,
  automatic = false,
  checkedSource?: ComicInfoDocument,
) {
  // Do the potentially long archive read before taking scanner and match locks.
  const existing = checkedSource ?? (await inspectSource(sourceOf(j)));
  await currentSource(c, j);
  const match = await importMatch(c, j.file_id);
  if (!match.chosen || (!automatic && !match.manual))
    throw new ImportError(409, "selection_required");
  const b = match.chosen.candidate;
  const { root, identity } = await destination(c);
  const row = (
    await c.query(
      "SELECT precision, publication_event(date_kind,status) AS publication FROM releases WHERE id=$1",
      [b.releaseId],
    )
  ).rows[0];
  const { document, changes } = xmlProposal(existing, match, row);
  const xmlSha256 = createHash("sha256")
    .update(serializeComicInfo(document))
    .digest("hex");
  const base = renderName({
    series: match.locks.series ?? b.seriesTitle,
    number: match.locks.number ?? b.numberLabel ?? "unnumbered",
    title: b.title,
    publisher: match.locks.publisher ?? b.publisher,
    format: match.locks.format ?? b.format,
    edition: match.locks.edition ?? b.editionLabel,
    releaseId: b.releaseId,
  });
  const hash = await outputHash(root, identity, base);
  const previous = (
    await c.query<Job>(
      `SELECT * FROM import_jobs WHERE state='IMPORTED'
 AND root_identity=$1 AND destination_name=$2 AND output_sha256=$3 ORDER BY updated_at DESC LIMIT 1`,
      [identity, base, hash],
    )
  ).rows[0];
  const copies = await c.query(
    "SELECT 1 FROM import_jobs WHERE release_id=$1 AND state='IMPORTED' AND id<>$2 LIMIT 1",
    [b.releaseId, j.id],
  );
  const duplicate = match.duplicate || !!copies.rowCount;
  let name = base;
  if (hash && collision === "keep-both") {
    name = destinationName(base.slice(0, -4) + " (" + j.id + ").cbz");
    if (await outputHash(root, identity, name))
      throw new ImportError(409, "destination_exists");
  }
  // Reuse only an independently verified previous output of the same edition,
  // source bytes and XML. ZIP timestamps can differ across independent rewrites.
  const identical =
    !!hash &&
    previous?.release_id === b.releaseId &&
    previous?.source_sha256 === j.source_sha256 &&
    previous?.manifest_json.xmlSha256 === xmlSha256;
  const skip = collision === "skip-identical" && identical;
  const blocked =
    hash && collision === "review"
      ? "destination_exists"
      : hash && collision === "skip-identical" && !skip
        ? "different_destination"
        : duplicate && collision !== "keep-both" && !skip
          ? "duplicate_review"
          : null;
  const automaticDecision =
    automatic && !blocked && !duplicate && !hash && automaticEnabled()
      ? await match.checkAutomaticPlan()
      : null;
  if (automatic && !automaticDecision)
    throw new ImportError(409, "manual_review_required");
  const summary = {
    sourceSha256: j.source_sha256,
    releaseId: b.releaseId,
    matchRevision: match.revision,
    evidence: match.fingerprint,
    xmlSha256,
    changes,
    collision,
    destination: name,
    existingSha256: hash,
    existingReleaseId: previous?.release_id ?? null,
    duplicate,
    blocked,
    skip,
    automatic,
    automaticDecision,
    format: b.format,
    edition: b.editionLabel,
    isbn: b.isbn13,
    source: b.source,
    sourceUrl: b.sourceUrl,
  };
  const signature = createHash("sha256")
    .update(JSON.stringify([root, identity, summary]))
    .digest("hex");
  return { manifest: { ...summary, signature }, document, root, identity };
}
export async function recheck(
  c: PoolClient,
  j: Job,
  checkedSource?: ComicInfoDocument,
) {
  if (j.state === "COMMITTING") {
    // Different templates or filenames can still identify the same edition.
    // Serialize the last duplicate check through publication and SQL commit.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,9009))", [
      "import-release/" + j.release_id,
    ]);
    // Read the candidate under the same lock used through publication. A
    // catalog refresh or settings change cannot slip between that read and link.
    await c.query(
      `SELECT r.id FROM releases r JOIN editions e ON e.id=r.edition_id
    JOIN publication_series s ON s.id=e.series_id JOIN publishers p ON p.id=s.publisher_id
    WHERE r.id=$1 FOR SHARE OF r,e,s,p`,
      [j.release_id],
    );
    if (j.manifest_json.automatic)
      await c.query("SELECT 1 FROM matching_settings FOR SHARE");
  }
  const p = await plan(
    c,
    j,
    j.manifest_json.collision as Collision,
    j.manifest_json.automatic === true,
    checkedSource,
  );
  if (
    p.manifest.signature !== j.manifest_json.signature ||
    p.manifest.blocked ||
    p.identity !== j.root_identity ||
    p.root !== j.target_root
  )
    throw new ImportError(409, "stale_preview");
  return p;
}
