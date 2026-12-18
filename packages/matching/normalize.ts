// Normalization for comparison only. Stored titles, numbers and filenames are never rewritten with these keys.

const STOP_WORDS = new Set(["the", "a", "an"]);

/** Lowercase, accents removed, "&" read as "and", apostrophes dropped, every other non-alphanumeric run a space. */
export function titleKey(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’‘`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * A looser key for romanization variants: leading articles dropped and the long vowels "ou", "oo" and "uu" folded,
 * so "Shounen" and "Shōnen" (whose accent `titleKey` already removed) compare equal. Used only after an exact key
 * comparison fails, and scored lower.
 */
export function looseKey(input: string): string {
  return titleKey(input)
    .split(" ")
    .filter((token, i) => !(i === 0 && STOP_WORDS.has(token)))
    .map((token) =>
      /^\d+$/.test(token)
        ? token
        : token.replace(/ou/g, "o").replace(/oo/g, "o").replace(/uu/g, "u"),
    )
    .join(" ");
}

function tokens(key: string) {
  return key.split(" ").filter((t) => t && !STOP_WORDS.has(t));
}

export interface TitleSimilarity {
  /** 1 exact key, 0.9 romanization variant, otherwise the token Dice coefficient (at most 0.85). */
  value: number;
  kind: "exact" | "variant" | "tokens" | "none";
}

/** Similarity of two titles in [0, 1]. A shared word or two is not a match: the Dice value is capped below a variant. */
export function titleSimilarity(a: string, b: string): TitleSimilarity {
  const [ka, kb] = [titleKey(a), titleKey(b)];
  if (!ka || !kb) return { value: 0, kind: "none" };
  if (ka === kb) return { value: 1, kind: "exact" };
  const [la, lb] = [looseKey(a), looseKey(b)];
  if (la && la === lb) return { value: 0.9, kind: "variant" };
  const ta = tokens(la);
  const tb = tokens(lb);
  if (!ta.length || !tb.length) return { value: 0, kind: "none" };
  const remaining = [...tb];
  let shared = 0;
  for (const t of ta) {
    const at = remaining.indexOf(t);
    if (at >= 0) {
      shared++;
      remaining.splice(at, 1);
    }
  }
  const dice = (2 * shared) / (ta.length + tb.length);
  return dice > 0
    ? { value: Math.min(0.85, dice * 0.85), kind: "tokens" }
    : { value: 0, kind: "none" };
}

/** A volume or number, normalized: "Vol. 01", "v1", "001" and "1" are all `{ label: "1" }`; "1-3" is a range. */
export interface NumberKey {
  label: string;
  start: number;
  end: number;
}

const NUMBER_TEXT =
  /^(?:#|no\.?|n°|vol(?:ume)?\.?|v\.?|tome|book)?\s*(\d+(?:\.\d+)?)(?:\s*[-–—~]\s*(\d+(?:\.\d+)?))?$/i;

const stripZeros = (n: string) =>
  n
    .replace(/^0+(?=\d)/, "")
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");

/** Parses a volume or number label; anything that is not a plain number or range gives null (no guessing). */
export function numberKey(
  input: string | number | null | undefined,
): NumberKey | null {
  if (input === null || input === undefined) return null;
  const text = String(input).trim();
  const m = NUMBER_TEXT.exec(text);
  if (!m) return null;
  const from = stripZeros(m[1]);
  const to = m[2] === undefined ? undefined : stripZeros(m[2]);
  const start = Number(from);
  const end = to === undefined ? start : Number(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    return null;
  if (to !== undefined && start === end) return { label: from, start, end };
  return { label: to === undefined ? from : `${from}-${to}`, start, end };
}

export const sameNumber = (a: NumberKey, b: NumberKey) =>
  a.start === b.start && a.end === b.end;
