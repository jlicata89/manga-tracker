import { SaxesParser, type SaxesAttributeNS, type SaxesTagNS } from "saxes";
import {
  AGE_RATING,
  COMICINFO_FIELDS,
  ELEMENT_ORDER,
  FIELD_DEFAULTS,
  FIELD_KIND,
  MANGA,
  PAGE_ATTRIBUTES,
  PAGE_TYPE,
  YES_NO,
  type ComicInfoFields,
  type ComicPageInfo,
  type FieldKind,
  type FieldName,
  type PageType,
} from "./schema.ts";

/** Upper bound for a ComicInfo.xml document. Real files are a few kilobytes. */
export const DEFAULT_MAX_COMICINFO_BYTES = 1024 * 1024;

/** An element or attribute the pinned schema does not define. It cannot be written back without making the XML invalid. */
export interface UnknownItem {
  /** Path such as `Tags`, `Pages/Page[3]@Rotation` or `Pages/Extra`. */
  path: string;
  /** The text content (elements) or attribute value, for display in a diff. */
  value: string;
}

/** A known element whose content does not match its schema type; the raw text is kept for review. */
export interface InvalidValue {
  path: string;
  raw: string;
  reason: string;
}

export interface ComicInfoDocument {
  fields: ComicInfoFields;
  /** `undefined` when the document has no <Pages> element. */
  pages?: ComicPageInfo[];
  unknown: UnknownItem[];
  invalid: InvalidValue[];
}

export type ComicInfoParseResult =
  | { status: "parsed"; document: ComicInfoDocument; warnings: string[] }
  | { status: "empty"; warnings: string[] }
  | { status: "invalid"; reason: string }
  | { status: "unsafe"; reason: string };

export function emptyDocument(): ComicInfoDocument {
  return { fields: {}, unknown: [], invalid: [] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------------------------------------------------

function decodeXml(bytes: Uint8Array): { text: string } | { error: string } {
  let encoding = "utf-8";
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  else if (bytes[0] === 0xff && bytes[1] === 0xfe)
    [encoding, start] = ["utf-16le", 2];
  else if (bytes[0] === 0xfe && bytes[1] === 0xff)
    [encoding, start] = ["utf-16be", 2];
  else if (bytes[0] === 0x3c && bytes[1] === 0x00) encoding = "utf-16le";
  else if (bytes[0] === 0x00 && bytes[1] === 0x3c) encoding = "utf-16be";
  else {
    // The declaration is ASCII-compatible in every 8-bit encoding the decoder supports.
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
    const declared =
      /^<\?xml[^>]*\bencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1];
    if (declared && !/^utf-?16/i.test(declared))
      encoding = declared.toLowerCase();
  }
  try {
    return {
      text: new TextDecoder(encoding, { fatal: true }).decode(
        bytes.subarray(start),
      ),
    };
  } catch (error) {
    return {
      error: `cannot decode as ${encoding}: ${(error as Error).message}`,
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Value parsing
// ---------------------------------------------------------------------------------------------------------------------

/** Strips XSD whitespace (space, tab, CR, LF) only; String.prototype.trim would also accept characters XML forbids. */
const xsdTrim = (text: string) => text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");

const INT_PATTERN = /^[+-]?\d+$/;
const LONG_PATTERN = /^[+-]?\d+$/;
const DECIMAL_PATTERN = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

function parseInt32(text: string): number | undefined {
  const t = xsdTrim(text);
  if (!INT_PATTERN.test(t)) return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) && n >= -2147483648 && n <= 2147483647
    ? n
    : undefined;
}

function parseLong(text: string): string | undefined {
  const t = xsdTrim(text);
  if (!LONG_PATTERN.test(t)) return undefined;
  const n = BigInt(t);
  return n >= -(2n ** 63n) && n < 2n ** 63n ? n.toString() : undefined;
}

/** xs:decimal 0..5 with at most two fraction digits (the Rating type). Returns the canonical text. */
function parseRating(text: string): string | undefined {
  const t = xsdTrim(text);
  if (!DECIMAL_PATTERN.test(t)) return undefined;
  const [, fraction = ""] = t.replace(/^[+-]/, "").split(".");
  if (fraction.replace(/0+$/, "").length > 2) return undefined;
  const n = Number(t);
  if (!(n >= 0 && n <= 5)) return undefined;
  return t;
}

function parseBoolean(text: string): boolean | undefined {
  const t = xsdTrim(text);
  if (t === "true" || t === "1") return true;
  if (t === "false" || t === "0") return false;
  return undefined;
}

function parseFieldValue(kind: FieldKind, text: string): unknown {
  switch (kind) {
    case "string":
      return text;
    case "int":
      return parseInt32(text);
    case "YesNo":
      return (YES_NO as readonly string[]).includes(xsdTrim(text))
        ? xsdTrim(text)
        : undefined;
    case "Manga":
      return (MANGA as readonly string[]).includes(xsdTrim(text))
        ? xsdTrim(text)
        : undefined;
    case "AgeRating":
      return (AGE_RATING as readonly string[]).includes(xsdTrim(text))
        ? xsdTrim(text)
        : undefined;
    case "Rating":
      return parseRating(text);
  }
}

function parsePageTypes(text: string): PageType[] | undefined {
  const tokens = xsdTrim(text)
    .split(/[ \t\r\n]+/)
    .filter(Boolean);
  if (tokens.length === 0) return undefined;
  return tokens.every((t) => (PAGE_TYPE as readonly string[]).includes(t))
    ? (tokens as PageType[])
    : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Tolerant reader
// ---------------------------------------------------------------------------------------------------------------------

const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const XSI_NAMESPACE = "http://www.w3.org/2001/XMLSchema-instance";

/**
 * Attributes that carry no metadata: namespace declarations and the xsi schema-location hints. Everything else that
 * the schema does not define, including xsi:nil and xsi:type, is kept as evidence. Namespaces are resolved, so a
 * prefix rebound to another namespace is not mistaken for xsi.
 */
const isIgnorableAttribute = (attribute: SaxesAttributeNS) =>
  attribute.uri === XMLNS_NAMESPACE ||
  attribute.name === "xmlns" ||
  (attribute.uri === XSI_NAMESPACE &&
    (attribute.local === "schemaLocation" ||
      attribute.local === "noNamespaceSchemaLocation"));

/**
 * Reads ComicInfo.xml tolerantly: any namespace prefix on the elements, any element order, UTF-8 or UTF-16 (with or
 * without a byte order mark) or a declared 8-bit encoding. A DOCTYPE is refused outright, so no DTD, internal entity
 * or external entity is ever processed (XXE and entity expansion). Values that do not match their schema type are
 * kept as raw text in `invalid`; elements and attributes the schema does not define are listed in `unknown`.
 */
export function parseComicInfo(
  bytes: Uint8Array,
  options: { maxBytes?: number } = {},
): ComicInfoParseResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_COMICINFO_BYTES;
  if (bytes.length > maxBytes)
    return { status: "unsafe", reason: `larger than ${maxBytes} bytes` };
  const decoded = decodeXml(bytes);
  if ("error" in decoded) return { status: "invalid", reason: decoded.error };
  if (decoded.text.trim() === "") return { status: "empty", warnings: [] };

  const document = emptyDocument();
  const warnings: string[] = [];
  const parser = new SaxesParser({ xmlns: true, position: true });
  let failure: ComicInfoParseResult | undefined;
  let depth = 0;
  let rootSeen = false;
  // State of the element being read at depth 2 (a ComicInfo child), of the current Page, and of an element the
  // schema does not allow inside Pages or a Page (captured whole, as text, so it is never dropped silently).
  let field:
    { name: string; text: string; hasChildElements: boolean } | undefined;
  let inPages = false;
  let pageIndex = 0;
  let pagePath: string | undefined;
  let captured: { path: string; text: string; depth: number } | undefined;
  const occurrences = new Map<string, number>();

  const fail = (result: ComicInfoParseResult) => {
    failure ??= result;
  };
  const unknownAttributes = (tag: SaxesTagNS, path: string) => {
    for (const attribute of Object.values(tag.attributes)) {
      if (!isIgnorableAttribute(attribute))
        document.unknown.push({
          path: `${path}@${attribute.name}`,
          value: attribute.value,
        });
    }
  };
  const addText = (text: string) => {
    if (captured) captured.text += text;
    else if (field && depth >= 2) field.text += text;
    else if (text.trim() !== "") {
      // ComicInfo, Pages and Page have element-only content: stray text is kept as an unknown item.
      const parent =
        depth === 1 ? "" : depth === 2 && inPages ? "Pages" : pagePath;
      if (parent !== undefined)
        document.unknown.push({ path: `${parent}#text`, value: text });
    }
  };

  parser.on("doctype", () =>
    fail({
      status: "unsafe",
      reason: "contains a DOCTYPE declaration (DTDs and entities are refused)",
    }),
  );
  parser.on("error", (error) =>
    fail({ status: "invalid", reason: error.message }),
  );
  parser.on("opentag", (tag: SaxesTagNS) => {
    depth++;
    const name = tag.local;
    if (captured) return;
    if (depth === 1) {
      rootSeen = true;
      if (name !== "ComicInfo")
        fail({
          status: "invalid",
          reason: `root element is <${tag.name}>, not <ComicInfo>`,
        });
      unknownAttributes(tag, "");
      return;
    }
    if (depth === 2) {
      const count = (occurrences.get(name) ?? 0) + 1;
      occurrences.set(name, count);
      if (count > 1 && (FIELD_KIND.has(name) || name === "Pages")) {
        warnings.push(
          `<${name}> appears more than once; the first occurrence is used`,
        );
        // Kept as an invalid item, so writing the document requires an explicit, reported drop.
        field = {
          name: `#duplicate:${name}[${count}]`,
          text: "",
          hasChildElements: false,
        };
        return;
      }
      if (name === "Pages") {
        inPages = true;
        document.pages = [];
        unknownAttributes(tag, "Pages");
        return;
      }
      field = { name, text: "", hasChildElements: false };
      unknownAttributes(tag, name);
      return;
    }
    if (depth === 3 && inPages) {
      if (name !== "Page") {
        captured = { path: `Pages/${name}`, text: "", depth };
        unknownAttributes(tag, captured.path);
        return;
      }
      pageIndex++;
      pagePath = `Pages/Page[${pageIndex}]`;
      readPage(tag, pageIndex, document);
      return;
    }
    if (depth === 4 && pagePath) {
      captured = { path: `${pagePath}/${name}`, text: "", depth };
      unknownAttributes(tag, captured.path);
      return;
    }
    if (field) field.hasChildElements = true;
  });
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("closetag", () => {
    if (captured && depth === captured.depth) {
      document.unknown.push({ path: captured.path, value: captured.text });
      captured = undefined;
    } else if (depth === 3 && pagePath) {
      pagePath = undefined;
    } else if (depth === 2) {
      if (inPages) inPages = false;
      else if (field) finishField(field, document);
      field = undefined;
    }
    depth--;
  });

  try {
    parser.write(decoded.text).close();
  } catch (error) {
    fail({ status: "invalid", reason: (error as Error).message });
  }
  if (failure) return failure;
  if (!rootSeen) return { status: "invalid", reason: "no root element" };
  return { status: "parsed", document, warnings };
}

function finishField(
  field: { name: string; text: string; hasChildElements: boolean },
  document: ComicInfoDocument,
) {
  if (field.name.startsWith("#duplicate:")) {
    document.invalid.push({
      path: field.name.slice("#duplicate:".length),
      raw: field.text,
      reason:
        "a repeated element (the schema allows one; the first occurrence is used)",
    });
    return;
  }
  const kind = FIELD_KIND.get(field.name);
  if (!kind) {
    document.unknown.push({ path: field.name, value: field.text });
    return;
  }
  if (field.hasChildElements) {
    document.invalid.push({
      path: field.name,
      raw: field.text,
      reason: "contains child elements",
    });
    return;
  }
  // An empty element takes the schema default (<Count/> is -1, <Manga/> is Unknown), as a schema-aware reader does.
  const defaultText = FIELD_DEFAULTS[field.name as FieldName];
  const text =
    field.text === "" && defaultText !== undefined ? defaultText : field.text;
  const value = parseFieldValue(kind, text);
  if (value === undefined) {
    document.invalid.push({
      path: field.name,
      raw: field.text,
      reason: `not a valid ${kind}`,
    });
    return;
  }
  (document.fields as Record<string, unknown>)[field.name] = value;
}

function readPage(tag: SaxesTagNS, index: number, document: ComicInfoDocument) {
  const path = `Pages/Page[${index}]`;
  const page: Partial<ComicPageInfo> = {};
  let ok = true;
  for (const attribute of Object.values(tag.attributes)) {
    if (isIgnorableAttribute(attribute)) continue;
    const raw = attribute.value;
    // Only unqualified attributes are ComicPageInfo attributes; a prefixed `o:Image` is kept as evidence.
    const name = attribute.uri === "" ? attribute.local : attribute.name;
    if (attribute.uri !== "") {
      document.unknown.push({ path: `${path}@${name}`, value: raw });
      continue;
    }
    const bad = (reason: string) => {
      document.invalid.push({ path: `${path}@${name}`, raw, reason });
      if (name === "Image") ok = false;
    };
    switch (name) {
      case "Image":
      case "ImageWidth":
      case "ImageHeight": {
        const n = parseInt32(raw);
        if (n === undefined) bad("not a valid int");
        else page[name] = n;
        break;
      }
      case "ImageSize": {
        const n = parseLong(raw);
        if (n === undefined) bad("not a valid long");
        else page.ImageSize = n;
        break;
      }
      case "DoublePage": {
        const b = parseBoolean(raw);
        if (b === undefined) bad("not a valid boolean");
        else page.DoublePage = b;
        break;
      }
      case "Type": {
        const types = parsePageTypes(raw);
        if (!types) bad("not a list of page types");
        else page.Type = types;
        break;
      }
      case "Key":
      case "Bookmark":
        page[name] = raw;
        break;
      default:
        document.unknown.push({ path: `${path}@${name}`, value: raw });
    }
  }
  if (page.Image === undefined) {
    if (ok)
      document.invalid.push({
        path,
        raw: "",
        reason: "has no Image attribute",
      });
    return;
  }
  document.pages!.push(page as ComicPageInfo);
}

// ---------------------------------------------------------------------------------------------------------------------
// Strict validation against the pinned schema
// ---------------------------------------------------------------------------------------------------------------------

// Characters XML 1.0 allows: tab, LF, CR, U+0020..U+D7FF, U+E000..U+FFFD and supplementary planes (no lone surrogates).
const INVALID_XML_CHAR = /[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/u;

export interface ValidationProblem {
  path: string;
  message: string;
}

function validateValue(
  path: string,
  kind: FieldKind,
  value: unknown,
  problems: ValidationProblem[],
) {
  switch (kind) {
    case "string":
      if (typeof value !== "string")
        problems.push({ path, message: "must be a string" });
      else if (INVALID_XML_CHAR.test(value))
        problems.push({
          path,
          message: "contains a character XML 1.0 cannot represent",
        });
      return;
    case "int":
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < -2147483648 ||
        value > 2147483647
      ) {
        problems.push({ path, message: "must be a 32-bit integer" });
      }
      return;
    case "Rating":
      if (typeof value !== "string" || parseRating(value) === undefined) {
        problems.push({
          path,
          message:
            "must be a decimal from 0 to 5 with at most two fraction digits",
        });
      }
      return;
    default: {
      const allowed =
        kind === "YesNo" ? YES_NO : kind === "Manga" ? MANGA : AGE_RATING;
      if (!(allowed as readonly unknown[]).includes(value))
        problems.push({
          path,
          message: `must be one of ${allowed.join(", ")}`,
        });
    }
  }
}

/**
 * Checks a document against the pinned v2.0 schema: only defined elements and attributes, every value of its schema
 * type. `unknown` and `invalid` entries make a document invalid for writing, because they cannot be represented.
 */
export function validateComicInfo(
  document: ComicInfoDocument,
): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  for (const [name, value] of Object.entries(document.fields)) {
    const kind = FIELD_KIND.get(name);
    if (!kind)
      problems.push({
        path: name,
        message: "is not an element of ComicInfo v2.0",
      });
    else if (value !== undefined) validateValue(name, kind, value, problems);
  }
  document.pages?.forEach((page, i) => {
    const path = `Pages/Page[${i + 1}]`;
    for (const name of Object.keys(page)) {
      if (!PAGE_ATTRIBUTES.some(([a]) => a === name))
        problems.push({
          path: `${path}@${name}`,
          message: "is not an attribute of ComicPageInfo",
        });
    }
    validateValue(`${path}@Image`, "int", page.Image, problems);
    for (const name of ["ImageWidth", "ImageHeight"] as const) {
      if (page[name] !== undefined)
        validateValue(`${path}@${name}`, "int", page[name], problems);
    }
    if (
      page.ImageSize !== undefined &&
      (typeof page.ImageSize !== "string" ||
        parseLong(page.ImageSize) !== page.ImageSize)
    ) {
      problems.push({
        path: `${path}@ImageSize`,
        message: "must be a 64-bit integer in decimal text",
      });
    }
    if (page.DoublePage !== undefined && typeof page.DoublePage !== "boolean")
      problems.push({
        path: `${path}@DoublePage`,
        message: "must be a boolean",
      });
    if (
      page.Type !== undefined &&
      (!Array.isArray(page.Type) ||
        page.Type.length === 0 ||
        !page.Type.every((t) => (PAGE_TYPE as readonly string[]).includes(t)))
    ) {
      problems.push({
        path: `${path}@Type`,
        message: "must be a non-empty list of page types",
      });
    }
    for (const name of ["Key", "Bookmark"] as const) {
      if (page[name] !== undefined)
        validateValue(`${path}@${name}`, "string", page[name], problems);
    }
  });
  for (const item of document.unknown)
    problems.push({
      path: item.path,
      message: "is not defined by ComicInfo v2.0",
    });
  for (const item of document.invalid)
    problems.push({
      path: item.path,
      message: `holds a value that is ${item.reason}`,
    });
  return problems;
}

/**
 * Validates serialized ComicInfo.xml strictly against the pinned schema: root <ComicInfo>, only schema elements in
 * schema order, each at most once, no unknown attributes, and every value of its type.
 */
export function validateComicInfoXml(bytes: Uint8Array): ValidationProblem[] {
  const parsed = parseComicInfo(bytes);
  if (parsed.status !== "parsed")
    return [
      {
        path: "",
        message: parsed.status === "empty" ? "is empty" : parsed.reason,
      },
    ];
  const problems = validateComicInfo(parsed.document);
  for (const warning of parsed.warnings)
    problems.push({ path: "", message: warning });
  // Element order and namespaces: re-read the document with namespaces resolved. The pinned XSD has no target
  // namespace, so every element must be in no namespace; a namespaced attribute may only be a namespace declaration or
  // an xsi schema-location hint. Enumeration values are checked as written: their XSD base type is xs:string, which
  // keeps whitespace, so " Yes " is not "Yes" even though the tolerant reader accepts it.
  const decoded = decodeXml(bytes);
  if ("error" in decoded)
    return [...problems, { path: "", message: decoded.error }];
  const parser = new SaxesParser({ xmlns: true });
  const order: string[] = [];
  let depth = 0;
  let element: { name: string; text: string } | undefined;
  const addText = (text: string) => {
    if (element && depth === 2) element.text += text;
  };
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("error", (error) => {
    problems.push({ path: "", message: error.message });
  });
  parser.on("opentag", (tag) => {
    depth++;
    if (depth === 1 && tag.local !== "ComicInfo")
      problems.push({
        path: tag.name,
        message: "root must be an unprefixed <ComicInfo>",
      });
    if (tag.uri !== "" || tag.prefix !== "")
      problems.push({
        path: tag.name,
        message:
          "must not carry a namespace or prefix (the schema has no target namespace)",
      });
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri !== "" && !isIgnorableAttribute(attribute))
        problems.push({
          path: `${tag.name}@${attribute.name}`,
          message: "is in a namespace the schema does not allow",
        });
    }
    if (depth === 2) {
      order.push(tag.local);
      element = { name: tag.local, text: "" };
    }
  });
  parser.on("closetag", () => {
    if (depth === 2 && element) {
      const kind = FIELD_KIND.get(element.name);
      const allowed: readonly string[] | undefined =
        kind === "YesNo"
          ? YES_NO
          : kind === "Manga"
            ? MANGA
            : kind === "AgeRating"
              ? AGE_RATING
              : undefined;
      if (
        allowed &&
        element.text !== "" &&
        !allowed.includes(element.text) &&
        allowed.includes(xsdTrim(element.text))
      )
        problems.push({
          path: element.name,
          message: `has whitespace around '${xsdTrim(element.text)}'; the enumeration value must be written exactly`,
        });
      element = undefined;
    }
    depth--;
  });
  try {
    parser.write(decoded.text).close();
  } catch (error) {
    problems.push({ path: "", message: (error as Error).message });
  }
  let last = -1;
  for (const name of order) {
    const position = ELEMENT_ORDER.indexOf(name);
    if (position === -1) continue; // already reported as unknown
    if (position <= last)
      problems.push({ path: name, message: "is out of schema order" });
    last = Math.max(last, position);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------------------------------------------------

const escapeText = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#xD;");
const escapeAttribute = (s: string) =>
  escapeText(s)
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;")
    .replace(/\n/g, "&#xA;");

export class ComicInfoValidationError extends Error {
  constructor(readonly problems: ValidationProblem[]) {
    super(
      `ComicInfo does not validate against ComicInfo v2.0: ${problems.map((p) => `${p.path} ${p.message}`).join("; ")}`,
    );
  }
}

/**
 * Serializes a document as UTF-8 ComicInfo.xml with the elements in schema order. Refuses a document that does not
 * validate, including one that still carries unknown or invalid items: drop them explicitly first (see
 * `withoutUnrepresentable`) so that no data is lost silently.
 */
export function serializeComicInfo(document: ComicInfoDocument): Uint8Array {
  const problems = validateComicInfo(document);
  if (problems.length > 0) throw new ComicInfoValidationError(problems);
  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  ];
  for (const name of ELEMENT_ORDER) {
    if (name === "Pages") {
      if (!document.pages) continue;
      if (document.pages.length === 0) {
        lines.push("  <Pages />");
        continue;
      }
      lines.push("  <Pages>");
      for (const page of document.pages) {
        const attributes = PAGE_ATTRIBUTES.flatMap(([attribute]) => {
          const value = page[attribute];
          if (value === undefined) return [];
          const text = Array.isArray(value) ? value.join(" ") : String(value);
          return [`${attribute}="${escapeAttribute(text)}"`];
        });
        lines.push(`    <Page ${attributes.join(" ")} />`);
      }
      lines.push("  </Pages>");
      continue;
    }
    const value = document.fields[name as FieldName];
    if (value === undefined) continue;
    lines.push(`  <${name}>${escapeText(String(value))}</${name}>`);
  }
  lines.push("</ComicInfo>", "");
  return new TextEncoder().encode(lines.join("\n"));
}

/** A copy without unknown and invalid items, plus the list of what was removed, for an explicit, reported drop. */
export function withoutUnrepresentable(document: ComicInfoDocument): {
  document: ComicInfoDocument;
  dropped: (UnknownItem | InvalidValue)[];
} {
  return {
    document: {
      ...document,
      fields: { ...document.fields },
      pages: document.pages?.map((p) => ({ ...p })),
      unknown: [],
      invalid: [],
    },
    dropped: [...document.unknown, ...document.invalid],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------------------------------

export type ComicInfoProposal = ComicInfoFields;

export interface FieldChange {
  field: FieldName;
  before: unknown;
  after: unknown;
  action: "added" | "replaced" | "kept-existing" | "unchanged";
}

export interface MergeOptions {
  /** Fields whose existing values the proposal may replace. By default existing values are always kept. */
  replace?: readonly FieldName[];
  /** Must be true for a proposal that sets Manga=YesAndRightToLeft: only confirmed right-to-left manga get it. */
  confirmedRightToLeft?: boolean;
}

export class ComicInfoPolicyError extends Error {}

/**
 * Merges proposed catalog metadata into an existing document. Existing (user-entered) values are kept unless the
 * field is listed in `replace`; the result lists a change for every proposed field so a per-field diff can be shown.
 * Pages, unknown and invalid items of the existing document are carried over unchanged.
 */
export function mergeComicInfo(
  existing: ComicInfoDocument | null,
  proposal: ComicInfoProposal,
  options: MergeOptions = {},
): { document: ComicInfoDocument; changes: FieldChange[] } {
  for (const name of Object.keys(proposal)) {
    if (!FIELD_KIND.has(name))
      throw new ComicInfoPolicyError(
        `'${name}' is not a ComicInfo v2.0 element; it cannot be written`,
      );
  }
  if (
    proposal.Manga === "YesAndRightToLeft" &&
    options.confirmedRightToLeft !== true
  ) {
    throw new ComicInfoPolicyError(
      "Manga=YesAndRightToLeft is written only for a confirmed right-to-left manga (confirmedRightToLeft)",
    );
  }
  const base = existing ?? emptyDocument();
  const document: ComicInfoDocument = {
    fields: { ...base.fields },
    pages: base.pages?.map((p) => ({ ...p })),
    unknown: [...base.unknown],
    invalid: [...base.invalid],
  };
  const replace = new Set(options.replace ?? []);
  const changes: FieldChange[] = [];
  for (const [name] of COMICINFO_FIELDS) {
    if (!(name in proposal)) continue;
    const after = proposal[name];
    const before = base.fields[name];
    const fields = document.fields as Record<string, unknown>;
    if (after === undefined) continue;
    if (before === undefined) {
      fields[name] = after;
      changes.push({ field: name, before, after, action: "added" });
    } else if (before === after) {
      changes.push({ field: name, before, after, action: "unchanged" });
    } else if (replace.has(name)) {
      fields[name] = after;
      changes.push({ field: name, before, after, action: "replaced" });
    } else {
      changes.push({ field: name, before, after, action: "kept-existing" });
    }
  }
  return { document, changes };
}
