// The transparent candidate scorer (spec section 7). The weights are the spec's provisional ranking weights: the raw
// score orders candidates and is never a probability. Calibrated confidence comes only from calibration.ts.
import {
  EDITION_TYPES,
  editionWords,
  type EditionType,
  type FileEvidence,
  type Sourced,
} from "./evidence.ts";
import {
  numberKey,
  sameNumber,
  titleKey,
  titleSimilarity,
} from "./normalize.ts";

export const SCORING_POLICY = {
  version: "manga-008/provisional-1",
  weights: {
    isbn: 0.32,
    title: 0.24,
    number: 0.18,
    publisher: 0.09,
    edition: 0.09,
    context: 0.05,
    corroboration: 0.03,
  },
} as const;

export type Signal = keyof typeof SCORING_POLICY.weights;
export const SIGNALS = Object.keys(SCORING_POLICY.weights) as Signal[];

/** A catalog release considered for a file, with what the catalog knows about its identity. */
export interface CatalogCandidate {
  releaseId: string;
  title: string;
  numberLabel: string | null;
  isbn13: string | null;
  releaseDate: string | null;
  status: string;
  source: string;
  sourceUrl: string | null;
  format: "print" | "digital" | "unknown";
  editionLabel: string;
  seriesId: string;
  seriesTitle: string;
  language: string;
  publisher: string;
  workTitle: string;
  aliases: string[];
  /** The series is the target of a persisted, user-approved mapping for one of this file's titles. */
  mapped: boolean;
  /** True when the release comes from a publisher adapter with a source URL (not manual or fixture data). */
  authoritative: boolean;
  /** Recorded disagreements between sources about this release's identity (release_identity_conflicts). */
  identityConflicts: {
    field: string;
    canonical: string;
    observed: string;
    sourceUrl: string | null;
  }[];
  /** Number of other catalog releases with the same ISBN-13. */
  isbnSharedWith: number;
}

export type Outcome = "match" | "partial" | "mismatch" | "absent";

export interface FeatureEvidence {
  signal: Signal;
  weight: number;
  outcome: Outcome;
  /** Agreement in [0, 1]; the contribution is weight × value. */
  value: number;
  contribution: number;
  file: { value: string; source: string; from: string }[];
  candidate: string | null;
  note: string;
}

export type ConflictField =
  | "isbn"
  | "title"
  | "number"
  | "publisher"
  | "language"
  | "edition"
  | "format"
  | "source";

export interface Conflict {
  field: ConflictField;
  note: string;
  file: { value: string; source: string; from: string }[];
  candidate: string | null;
  sourceUrl: string | null;
}

export interface ScoredCandidate {
  candidate: CatalogCandidate;
  rawScore: number;
  features: FeatureEvidence[];
  conflicts: Conflict[];
  /** Share of the seven signals with no evidence on either side. */
  missingRate: number;
}

const shown = <T>(items: Sourced<T>[]) =>
  items.map((i) => ({
    value: String(i.value),
    source: i.source,
    from: i.from,
  }));

function feature(
  signal: Signal,
  outcome: Outcome,
  value: number,
  file: FeatureEvidence["file"],
  candidate: string | null,
  note: string,
): FeatureEvidence {
  const weight = SCORING_POLICY.weights[signal];
  return {
    signal,
    weight,
    outcome,
    value,
    contribution: Math.round(weight * value * 10000) / 10000,
    file,
    candidate,
    note,
  };
}

/** Edition types a catalog edition declares in its label or release title. */
export function candidateEditionTypes(c: CatalogCandidate): EditionType[] {
  const words = new Set([
    ...editionWords(c.editionLabel),
    ...editionWords(c.title),
  ]);
  return EDITION_TYPES.filter((t) => words.has(t));
}

function publisherAgrees(a: string, b: string) {
  const [ta, tb] = [titleKey(a).split(" "), titleKey(b).split(" ")];
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return short.length > 0 && short.every((t) => long.includes(t));
}

function yearOf(date: string | null) {
  return date ? Number(date.slice(0, 4)) : null;
}

export function scoreCandidate(
  e: FileEvidence,
  c: CatalogCandidate,
): ScoredCandidate {
  const features: FeatureEvidence[] = [];
  const conflicts: Conflict[] = [];
  const conflict = (
    field: ConflictField,
    note: string,
    file: FeatureEvidence["file"],
    candidate: string | null,
  ) => conflicts.push({ field, note, file, candidate, sourceUrl: c.sourceUrl });

  // ISBN-13.
  {
    const file = shown(e.isbns);
    if (!e.isbns.length || !c.isbn13)
      features.push(
        feature(
          "isbn",
          "absent",
          0,
          file,
          c.isbn13,
          e.isbns.length
            ? "the candidate has no ISBN"
            : "the file has no valid ISBN",
        ),
      );
    else if (e.isbns.some((i) => i.value === c.isbn13)) {
      features.push(
        feature(
          "isbn",
          "match",
          1,
          file,
          c.isbn13,
          "the file's ISBN is the candidate's",
        ),
      );
    } else {
      features.push(
        feature(
          "isbn",
          "mismatch",
          0,
          file,
          c.isbn13,
          "the file's ISBN differs from the candidate's",
        ),
      );
      conflict(
        "isbn",
        "the file's ISBN differs from the candidate's",
        file,
        c.isbn13,
      );
    }
    // Two different valid ISBNs in one file are ambiguous whatever the candidate carries.
    if (e.isbns.length > 1)
      conflict(
        "isbn",
        `the file carries ${e.isbns.length} different ISBNs`,
        file,
        c.isbn13,
      );
    if (c.isbn13 && c.isbnSharedWith > 0)
      conflict(
        "source",
        `the catalog has ${c.isbnSharedWith} other release(s) with ISBN ${c.isbn13}`,
        [],
        c.isbn13,
      );
  }

  // Title and known aliases.
  {
    const names = [c.seriesTitle, c.workTitle, ...c.aliases];
    let best = {
      value: 0,
      kind: "none" as string,
      file: e.titles[0],
      name: c.seriesTitle,
    };
    for (const t of e.titles)
      for (const name of names) {
        const s = titleSimilarity(t.value, name);
        if (s.value > best.value)
          best = { value: s.value, kind: s.kind, file: t, name };
      }
    const file = shown(e.titles);
    if (c.mapped && best.value < 1)
      features.push(
        feature(
          "title",
          "match",
          1,
          file,
          c.seriesTitle,
          "a user-approved mapping links this title to the series",
        ),
      );
    else if (!e.titles.length)
      features.push(
        feature(
          "title",
          "absent",
          0,
          file,
          c.seriesTitle,
          "the file names no title",
        ),
      );
    else if (best.value >= 0.9)
      features.push(
        feature(
          "title",
          "match",
          best.value,
          file,
          best.name,
          `${best.kind} title match`,
        ),
      );
    else if (best.value >= 0.5)
      features.push(
        feature(
          "title",
          "partial",
          best.value,
          file,
          best.name,
          "titles share words",
        ),
      );
    else {
      features.push(
        feature(
          "title",
          "mismatch",
          best.value,
          file,
          c.seriesTitle,
          "no title of the file resembles the candidate's",
        ),
      );
      conflict(
        "title",
        "no title of the file resembles the candidate's",
        file,
        c.seriesTitle,
      );
    }
    for (const ic of e.internalConflicts.filter((x) => x.field === "title"))
      conflict("title", ic.note, shown(ic.values), c.seriesTitle);
  }

  // Volume, chapter or omnibus number.
  const candidateNumber = numberKey(c.numberLabel);
  {
    const file = e.number
      ? shown([{ ...e.number, value: e.number.value.label }])
      : [];
    if (e.number && candidateNumber) {
      if (sameNumber(e.number.value, candidateNumber))
        features.push(
          feature(
            "number",
            "match",
            1,
            file,
            c.numberLabel,
            "same volume number",
          ),
        );
      else {
        features.push(
          feature(
            "number",
            "mismatch",
            0,
            file,
            c.numberLabel,
            "different volume number",
          ),
        );
        conflict(
          "number",
          `the file is number ${e.number.value.label}; the candidate is ${c.numberLabel}`,
          file,
          c.numberLabel,
        );
      }
    } else if (e.number && !candidateNumber)
      features.push(
        feature(
          "number",
          "absent",
          0,
          file,
          c.numberLabel,
          "the candidate has no parsable number",
        ),
      );
    else if (!e.number && e.chapter && candidateNumber) {
      const chapter = shown([e.chapter]);
      features.push(
        feature(
          "number",
          "mismatch",
          0,
          chapter,
          c.numberLabel,
          "a chapter collection, not a volume",
        ),
      );
      conflict(
        "number",
        `the file holds chapters ${e.chapter.value}; the candidate is volume ${c.numberLabel}`,
        chapter,
        c.numberLabel,
      );
    } else if (
      !e.number &&
      !candidateNumber &&
      c.numberLabel === null &&
      !e.chapter
    )
      features.push(
        feature(
          "number",
          "match",
          1,
          [],
          null,
          "neither has a number (one-shot)",
        ),
      );
    else
      features.push(
        feature(
          "number",
          "absent",
          0,
          file,
          c.numberLabel,
          "the file has no volume number",
        ),
      );
    for (const ic of e.internalConflicts.filter((x) => x.field === "number"))
      conflict("number", ic.note, shown(ic.values), c.numberLabel);
  }

  // Publisher or imprint. An explicit Publisher (or a lock) decides; an imprint counts only when no publisher is
  // named, so a matching imprint never masks a contradicting publisher.
  {
    const file = shown(e.publishers);
    const explicit = e.publishers.filter((p) => p.from !== "Imprint");
    const imprints = e.publishers.filter((p) => p.from === "Imprint");
    if (!e.publishers.length)
      features.push(
        feature(
          "publisher",
          "absent",
          0,
          file,
          c.publisher,
          "the file names no publisher",
        ),
      );
    else if (explicit.length) {
      if (explicit.some((p) => publisherAgrees(p.value, c.publisher)))
        features.push(
          feature("publisher", "match", 1, file, c.publisher, "same publisher"),
        );
      else {
        features.push(
          feature(
            "publisher",
            "mismatch",
            0,
            file,
            c.publisher,
            "different publisher",
          ),
        );
        conflict(
          "publisher",
          "the file names a different publisher",
          file,
          c.publisher,
        );
      }
    } else if (imprints.some((p) => publisherAgrees(p.value, c.publisher)))
      features.push(
        feature(
          "publisher",
          "match",
          1,
          file,
          c.publisher,
          "the imprint names the candidate's publisher",
        ),
      );
    else
      features.push(
        feature(
          "publisher",
          "absent",
          0,
          file,
          c.publisher,
          "only an imprint is named; it is not the candidate's publisher name",
        ),
      );
  }

  // Edition, format and language.
  {
    const parts: number[] = [];
    const notes: string[] = [];
    const file = [
      ...shown(e.editionTypes),
      ...shown(e.formats),
      ...(e.language ? shown([e.language]) : []),
    ];
    const describe = `${c.language} ${c.format} ${c.editionLabel}`;
    const before = conflicts.length;
    if (c.language !== "en") {
      conflict(
        "language",
        `the candidate is a '${c.language}' edition, not English`,
        file,
        c.language,
      );
      parts.push(0);
    }
    if (e.language) {
      if (e.language.value !== c.language) {
        conflict(
          "language",
          `the file's language is '${e.language.value}'; the candidate's is '${c.language}'`,
          shown([e.language]),
          c.language,
        );
        parts.push(0);
      } else parts.push(1);
    }
    if (e.formats.length && c.format !== "unknown") {
      const formats = new Set(e.formats.map((f) => f.value));
      if (formats.size > 1 || !formats.has(c.format)) {
        conflict(
          "format",
          `the file says ${[...formats].join(" and ")}; the candidate is ${c.format}`,
          shown(e.formats),
          c.format,
        );
        parts.push(0);
      } else parts.push(1);
    }
    const types = candidateEditionTypes(c);
    const fileTypes = new Set(e.editionTypes.map((t) => t.value));
    const missingOnCandidate = [...fileTypes].filter(
      (t) => !types.includes(t as EditionType),
    );
    if (missingOnCandidate.length) {
      conflict(
        "edition",
        `the file says ${missingOnCandidate.join(", ")}; the candidate edition is '${c.editionLabel}'`,
        shown(e.editionTypes),
        c.editionLabel,
      );
      parts.push(0);
    } else if (types.length && !fileTypes.size) {
      if (e.editionAsserted) {
        conflict(
          "edition",
          `the file is locked as a standard edition; the candidate is ${types.join(", ")}`,
          [],
          c.editionLabel,
        );
        parts.push(0);
      } else {
        notes.push(
          `the candidate is a ${types.join(", ")} edition; the file does not say so`,
        );
        parts.push(0);
      }
    } else if (fileTypes.size || e.editionAsserted) parts.push(1);
    else {
      // Neither names a special edition: weak agreement with a standard edition, never a full match.
      notes.push("neither names a special edition");
      parts.push(0.5);
    }
    const failed = conflicts.length > before;
    if (failed)
      features.push(
        feature(
          "edition",
          "mismatch",
          0,
          file,
          describe,
          "edition, format or language disagree",
        ),
      );
    else {
      const value = parts.reduce((a, b) => a + b, 0) / parts.length;
      features.push(
        feature(
          "edition",
          value === 1 ? "match" : "partial",
          value,
          file,
          describe,
          notes.join("; ") || "edition, format and language agree",
        ),
      );
    }
  }

  // Embedded metadata and directory context.
  {
    const names = [c.seriesTitle, c.workTitle, ...c.aliases];
    const hit = e.context.find((x) =>
      names.some((n) => titleSimilarity(x.value, n).value >= 0.9),
    );
    const file = shown(e.context);
    features.push(
      hit
        ? feature(
            "context",
            "match",
            1,
            shown([hit]),
            c.seriesTitle,
            `${hit.from} names the series`,
          )
        : feature(
            "context",
            "absent",
            0,
            file,
            c.seriesTitle,
            "no directory or embedded series context names the candidate",
          ),
    );
  }

  // Date and creator corroboration. The catalog holds no creators yet, so only the year is compared.
  {
    const year = yearOf(c.releaseDate);
    const embedded = e.years.find((y) => y.source === "comicinfo");
    const fromPath = e.years.find((y) => y.source === "filename");
    const file = shown(e.years);
    if (year === null || (!embedded && !fromPath))
      features.push(
        feature(
          "corroboration",
          "absent",
          0,
          file,
          year === null ? null : String(year),
          "no year to compare",
        ),
      );
    else if (embedded && embedded.value === year)
      features.push(
        feature(
          "corroboration",
          "match",
          1,
          file,
          String(year),
          "ComicInfo year equals the release year",
        ),
      );
    else if (embedded)
      features.push(
        feature(
          "corroboration",
          "mismatch",
          0,
          file,
          String(year),
          "ComicInfo year differs from the release year (dates are not identity)",
        ),
      );
    else if (fromPath && fromPath.value === year)
      features.push(
        feature(
          "corroboration",
          "partial",
          0.5,
          file,
          String(year),
          "the filename year equals the release year",
        ),
      );
    else
      features.push(
        feature(
          "corroboration",
          "absent",
          0,
          file,
          String(year),
          "the filename year is often the series' start year; not compared",
        ),
      );
  }

  for (const ic of c.identityConflicts)
    conflicts.push({
      field: "source",
      note: `sources disagree about this release's ${ic.field}: '${ic.canonical}' and '${ic.observed}'`,
      file: [],
      candidate: ic.canonical,
      sourceUrl: ic.sourceUrl,
    });

  const rawScore =
    Math.round(features.reduce((s, f) => s + f.contribution, 0) * 10000) /
    10000;
  const missingRate =
    features.filter((f) => f.outcome === "absent").length / features.length;
  return { candidate: c, rawScore, features, conflicts, missingRate };
}

/** Scores and ranks candidates: highest raw score first, ties by release id for a stable order. */
export function rankCandidates(
  e: FileEvidence,
  candidates: CatalogCandidate[],
) {
  return candidates
    .map((c) => scoreCandidate(e, c))
    .sort(
      (a, b) =>
        b.rawScore - a.rawScore ||
        a.candidate.releaseId.localeCompare(b.candidate.releaseId),
    );
}
