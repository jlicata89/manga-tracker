// Alternate evidence read from a file's name and parent directories (spec section 5, step 4). It is only evidence for
// matching (MANGA-008): nothing here is treated as fact, and the stored filename is never rewritten.

export interface PathEvidence {
  fileName: string;
  /** Title text before any volume or chapter marker, with tags and separators removed. */
  series?: string;
  /** Volume number or range as written, normalized ("1", "1.5", "1-3"). */
  volume?: string;
  chapter?: string;
  year?: number;
  /** Bracketed or parenthesized tags, such as "Digital" or a group name. */
  tags: string[];
  /** Edition words found anywhere in the name: omnibus, deluxe, collector's, digital, print... */
  editionHints: string[];
  /** Parent directory names, nearest first. A parent is often the series name. */
  parents: string[];
}

const EDITION_WORDS: [RegExp, string][] = [
  [/\bomnibus\b/i, "omnibus"],
  [/\b(?:\d-in-\d|\d in \d)\b/i, "omnibus"],
  [/\bdeluxe\b/i, "deluxe"],
  [/\bcollector'?s\b/i, "collectors"],
  [/\bhardcover\b/i, "hardcover"],
  [/\bbox ?set\b/i, "box-set"],
  [/\bdigital\b/i, "digital"],
  [/\bprint\b/i, "print"],
];

const NUMBER = String.raw`(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?`;
const VOLUME = new RegExp(
  String.raw`(?:^|[\s_\-.(\[])(?:v|vol\.?|volume|tome)\s*` +
    NUMBER +
    String.raw`(?![\w])`,
  "i",
);
const CHAPTER = new RegExp(
  String.raw`(?:^|[\s_\-.(\[])(?:c|ch\.?|chapter)\s*` +
    NUMBER +
    String.raw`(?![\w])`,
  "i",
);
const HASH_NUMBER = new RegExp(
  String.raw`#\s*` + NUMBER + String.raw`(?![\w])`,
);
const TRAILING_NUMBER = new RegExp(String.raw`\s` + NUMBER + String.raw`\s*$`);

const stripZeros = (n: string) => n.replace(/^0+(?=\d)/, "");
const range = (from: string, to: string | undefined) =>
  to ? `${stripZeros(from)}-${stripZeros(to)}` : stripZeros(from);

const clean = (text: string) =>
  text
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[\s\-–—:,.]+$/u, "")
    .replace(/^[\s\-–—:,.]+/u, "")
    .trim();

export function pathEvidence(relativePath: string): PathEvidence {
  const segments = relativePath.split("/");
  const fileName = segments[segments.length - 1];
  const parents = segments.slice(0, -1).reverse();
  // Underscores often stand in for spaces ("Berserk_Volume_2").
  const stem = fileName.replace(/\.cbz$/i, "").replace(/_/g, " ");

  const tags: string[] = [];
  let year: number | undefined;
  const withoutTags = stem.replace(/[([{]([^)\]}]*)[)\]}]/g, (_, inner) => {
    const tag = String(inner).trim();
    if (/^(19|20)\d{2}$/.test(tag) && year === undefined) year = Number(tag);
    else if (tag) tags.push(tag);
    return " ";
  });

  const evidence: PathEvidence = {
    fileName,
    tags,
    editionHints: [],
    parents,
  };
  if (year !== undefined) evidence.year = year;
  for (const [pattern, hint] of EDITION_WORDS)
    if (pattern.test(stem) && !evidence.editionHints.includes(hint))
      evidence.editionHints.push(hint);

  let cut = withoutTags.length;
  const volume = VOLUME.exec(withoutTags);
  if (volume) {
    evidence.volume = range(volume[1], volume[2]);
    cut = Math.min(cut, volume.index);
  }
  const chapter = CHAPTER.exec(withoutTags);
  if (chapter) {
    evidence.chapter = range(chapter[1], chapter[2]);
    cut = Math.min(cut, chapter.index);
  }
  if (!volume && !chapter) {
    const numbered =
      HASH_NUMBER.exec(withoutTags) ?? TRAILING_NUMBER.exec(withoutTags);
    if (numbered) {
      evidence.volume = range(numbered[1], numbered[2]);
      cut = Math.min(cut, numbered.index);
    }
  }
  const series = clean(withoutTags.slice(0, cut));
  if (series) evidence.series = series;
  return evidence;
}
