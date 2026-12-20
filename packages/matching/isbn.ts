// ISBN evidence from free text (ComicInfo Notes, Web, GTIN, filename tags). Only check-digit-valid ISBNs count as
// evidence; a 13-digit 978/979 number with a wrong check digit is reported separately so review can see it.

export function isValidIsbn13(value: string): boolean {
  if (!/^97[89]\d{10}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(value[i]) * (i % 2 ? 3 : 1);
  return sum % 10 === 0;
}

export function isValidIsbn10(value: string): boolean {
  if (!/^\d{9}[\dX]$/i.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const c = value[i].toUpperCase();
    sum += (c === "X" ? 10 : Number(c)) * (10 - i);
  }
  return sum % 11 === 0;
}

/** The ISBN-13 of a valid ISBN-10 (978 prefix). */
export function isbn10To13(value: string): string {
  const core = "978" + value.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
  return core + String((10 - (sum % 10)) % 10);
}

export interface IsbnExtraction {
  /** Distinct valid ISBN-13s, ISBN-10s converted, in order of appearance. */
  valid: string[];
  /** 13-digit 978/979 numbers whose check digit is wrong. */
  invalid: string[];
}

// Digit runs that may contain single hyphens or spaces between groups, as ISBNs are usually printed.
const CANDIDATE = /(?<![\dX])(?:\d[- ]?){9,12}[\dX](?![\dX])/gi;

export function extractIsbns(text: string | undefined | null): IsbnExtraction {
  const result: IsbnExtraction = { valid: [], invalid: [] };
  if (!text) return result;
  for (const match of text.matchAll(CANDIDATE)) {
    const compact = match[0].replace(/[- ]/g, "").toUpperCase();
    let isbn: string | undefined;
    if (compact.length === 13) {
      if (isValidIsbn13(compact)) isbn = compact;
      else if (/^97[89]\d{10}$/.test(compact)) {
        if (!result.invalid.includes(compact)) result.invalid.push(compact);
        continue;
      }
    } else if (compact.length === 10 && isValidIsbn10(compact))
      isbn = isbn10To13(compact);
    if (isbn && !result.valid.includes(isbn)) result.valid.push(isbn);
  }
  return result;
}
