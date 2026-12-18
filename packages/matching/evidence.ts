// What a scanned file says about itself, with the provenance of every value (spec section 5, step 4). Embedded
// ComicInfo, the filename and parent directories are evidence, not truth; a user field lock replaces them.
import type { PathEvidence } from "../library/evidence.ts";
import { extractIsbns } from "./isbn.ts";
import { numberKey, titleSimilarity, type NumberKey } from "./normalize.ts";

export type EvidenceSource = "comicinfo" | "filename" | "directory" | "lock";

export interface Sourced<T> {
  value: T;
  source: EvidenceSource;
  /** The element or part the value came from, e.g. "Series", "GTIN", "volume marker". */
  from: string;
}

/** Fields a user may lock on a file. A locked value replaces every extracted value of that field. */
export const LOCKABLE_FIELDS = [
  "series",
  "number",
  "isbn",
  "publisher",
  "language",
  "edition",
  "format",
] as const;
export type LockableField = (typeof LOCKABLE_FIELDS)[number];
export type FieldLocks = Partial<Record<LockableField, string>>;

export const EDITION_TYPES = [
  "omnibus",
  "deluxe",
  "collectors",
  "box-set",
  "special",
] as const;
export type EditionType = (typeof EDITION_TYPES)[number];

const EDITION_PATTERNS: [RegExp, EditionType | "digital" | "print"][] = [
  [/\bomnibus\b|\b\d[- ]in[- ]\d\b/i, "omnibus"],
  [/\bdeluxe\b/i, "deluxe"],
  [/\bcollector'?s\b/i, "collectors"],
  [/\bbox ?set\b/i, "box-set"],
  [/\b(?:special|grimoire) edition\b/i, "special"],
  [/\bdigital\b/i, "digital"],
  [/\bprint\b/i, "print"],
];

/** Edition words in a text: omnibus, deluxe, collector's, box set, special edition, digital, print. */
export function editionWords(text: string | undefined | null): string[] {
  if (!text) return [];
  return EDITION_PATTERNS.filter(([p]) => p.test(text)).map(([, w]) => w);
}

/** The library_files columns matching reads. */
export interface ScannedFile {
  id: string;
  relative_path: string;
  sha256: string | null;
  archive_status: "valid" | "corrupt" | "unreadable";
  comicinfo: ComicInfoSummary | null;
  path_evidence: PathEvidence | Record<string, never>;
  unseen_since: string | Date | null;
  missing_since: string | Date | null;
}

/** The scanner's stored ComicInfo summary (packages/library/scan.ts). */
export interface ComicInfoSummary {
  status: string;
  fields?: Record<string, unknown>;
  /** Values of schema-unknown identifier elements kept by the scanner (inspector version 2): GTIN. */
  identifiers?: { GTIN?: string };
}

export interface InternalConflict {
  field: "title" | "number" | "isbn";
  values: Sourced<string>[];
  note: string;
}

export interface FileEvidence {
  fileId: string;
  relativePath: string;
  sha256: string | null;
  archiveStatus: ScannedFile["archive_status"];
  present: boolean;
  comicInfoStatus: string;
  titles: Sourced<string>[];
  numbers: Sourced<NumberKey>[];
  /** The number matching uses: a lock, else ComicInfo, else the filename. */
  number: Sourced<NumberKey> | null;
  chapter: Sourced<string> | null;
  isbns: Sourced<string>[];
  invalidIsbns: Sourced<string>[];
  publishers: Sourced<string>[];
  language: Sourced<string> | null;
  editionTypes: Sourced<EditionType>[];
  /** True when an edition lock states the edition, so an empty `editionTypes` means "standard", not "unknown". */
  editionAsserted: boolean;
  formats: Sourced<"digital" | "print">[];
  years: Sourced<number>[];
  context: Sourced<string>[];
  internalConflicts: InternalConflict[];
  locks: FieldLocks;
}

const str = (v: unknown) =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

function pushUnique<T>(list: Sourced<T>[], item: Sourced<T>) {
  if (!list.some((x) => x.value === item.value)) list.push(item);
}

export function fileEvidence(
  file: ScannedFile,
  locks: FieldLocks = {},
): FileEvidence {
  const fields = file.comicinfo?.fields ?? {};
  const path = file.path_evidence as Partial<PathEvidence>;
  const e: FileEvidence = {
    fileId: file.id,
    relativePath: file.relative_path,
    sha256: file.sha256,
    archiveStatus: file.archive_status,
    present: file.unseen_since === null && file.missing_since === null,
    comicInfoStatus: file.comicinfo?.status ?? "absent",
    titles: [],
    numbers: [],
    number: null,
    chapter: null,
    isbns: [],
    invalidIsbns: [],
    publishers: [],
    language: null,
    editionTypes: [],
    editionAsserted: locks.edition !== undefined,
    formats: [],
    years: [],
    context: [],
    internalConflicts: [],
    locks,
  };

  // Titles.
  if (locks.series)
    e.titles.push({ value: locks.series, source: "lock", from: "series" });
  else {
    const series = str(fields.Series);
    if (series)
      e.titles.push({ value: series, source: "comicinfo", from: "Series" });
    if (path.series)
      pushUnique(e.titles, {
        value: path.series,
        source: "filename",
        from: "series text",
      });
    if (
      series &&
      path.series &&
      titleSimilarity(series, path.series).value < 0.5
    )
      e.internalConflicts.push({
        field: "title",
        values: e.titles.slice(0, 2),
        note: "ComicInfo Series and the filename name different titles",
      });
  }

  // Numbers.
  if (locks.number) {
    const key = numberKey(locks.number);
    if (key) e.numbers.push({ value: key, source: "lock", from: "number" });
  } else {
    const number = numberKey(str(fields.Number));
    if (number)
      e.numbers.push({ value: number, source: "comicinfo", from: "Number" });
    // Western comics use Volume for the series volume (often a year); only a small Volume is read as a number.
    const volume =
      typeof fields.Volume === "number" && fields.Volume < 1000
        ? numberKey(fields.Volume)
        : null;
    if (!number && volume)
      e.numbers.push({ value: volume, source: "comicinfo", from: "Volume" });
    const fromPath = numberKey(path.volume);
    if (fromPath)
      e.numbers.push({
        value: fromPath,
        source: "filename",
        from: "volume marker",
      });
    const labels = new Set(
      e.numbers.map((n) => `${n.value.start}-${n.value.end}`),
    );
    if (labels.size > 1)
      e.internalConflicts.push({
        field: "number",
        values: e.numbers.map((n) => ({ ...n, value: n.value.label })),
        note: "the file's number sources disagree",
      });
  }
  e.number = e.numbers[0] ?? null;
  if (path.chapter && !locks.number)
    e.chapter = {
      value: path.chapter,
      source: "filename",
      from: "chapter marker",
    };

  // ISBNs: lock, else ComicInfo GTIN, Notes and Web, and filename tags.
  const addIsbns = (
    text: string | undefined,
    source: EvidenceSource,
    from: string,
  ) => {
    const found = extractIsbns(text);
    for (const v of found.valid)
      pushUnique(e.isbns, { value: v, source, from });
    for (const v of found.invalid)
      pushUnique(e.invalidIsbns, { value: v, source, from });
  };
  if (locks.isbn) addIsbns(locks.isbn, "lock", "isbn");
  else {
    addIsbns(str(file.comicinfo?.identifiers?.GTIN), "comicinfo", "GTIN");
    addIsbns(str(fields.Notes), "comicinfo", "Notes");
    addIsbns(str(fields.Web), "comicinfo", "Web");
    for (const tag of path.tags ?? []) addIsbns(tag, "filename", "tag");
    if (e.isbns.length > 1)
      e.internalConflicts.push({
        field: "isbn",
        values: e.isbns,
        note: `the file carries ${e.isbns.length} different ISBNs`,
      });
  }

  // Publisher and imprint.
  if (locks.publisher)
    e.publishers.push({
      value: locks.publisher,
      source: "lock",
      from: "publisher",
    });
  else {
    const publisher = str(fields.Publisher);
    if (publisher)
      e.publishers.push({
        value: publisher,
        source: "comicinfo",
        from: "Publisher",
      });
    const imprint = str(fields.Imprint);
    if (imprint)
      pushUnique(e.publishers, {
        value: imprint,
        source: "comicinfo",
        from: "Imprint",
      });
  }

  // Language: the primary subtag of LanguageISO.
  const language = locks.language ?? str(fields.LanguageISO);
  if (language)
    e.language = {
      value: language.toLowerCase().split(/[-_]/)[0],
      source: locks.language ? "lock" : "comicinfo",
      from: locks.language ? "language" : "LanguageISO",
    };

  // Edition type and format words. Format words are always extracted; an edition lock replaces only edition types,
  // and a format lock replaces only formats.
  const extracted: [string | undefined, EvidenceSource, string][] = [
    [str(fields.Format), "comicinfo", "Format"],
    [str(fields.Series), "comicinfo", "Series"],
    [str(fields.Title), "comicinfo", "Title"],
    [path.fileName, "filename", "name"],
  ];
  for (const [text, source, from] of extracted)
    for (const w of editionWords(text)) {
      if (w === "digital" || w === "print")
        pushUnique(e.formats, { value: w, source, from });
      else if (locks.edition === undefined)
        pushUnique(e.editionTypes, { value: w, source, from });
    }
  if (locks.edition !== undefined)
    // A lock of "standard" (or any text without an edition word) asserts a standard edition.
    for (const w of editionWords(locks.edition))
      if (w !== "digital" && w !== "print")
        pushUnique(e.editionTypes, {
          value: w,
          source: "lock",
          from: "edition",
        });
  if (locks.format === "digital" || locks.format === "print")
    e.formats = [{ value: locks.format, source: "lock", from: "format" }];

  // Years and context.
  if (typeof fields.Year === "number")
    e.years.push({ value: fields.Year, source: "comicinfo", from: "Year" });
  if (typeof path.year === "number")
    e.years.push({ value: path.year, source: "filename", from: "year tag" });
  for (const name of ["AlternateSeries", "SeriesGroup"] as const) {
    const v = str(fields[name]);
    if (v) e.context.push({ value: v, source: "comicinfo", from: name });
  }
  for (const parent of (path.parents ?? []).slice(0, 2))
    e.context.push({
      value: parent,
      source: "directory",
      from: "parent directory",
    });
  return e;
}
