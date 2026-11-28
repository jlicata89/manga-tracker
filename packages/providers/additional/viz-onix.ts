import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { load, type CheerioAPI } from "cheerio";
import { SaxesParser } from "saxes";
import {
  candidate,
  isbn,
  isoDay,
  type MetadataProvider,
  type ReleaseCandidate,
} from "../index";

export const maxFeedBytes = 8 * 1024 * 1024;
type Nodes = ReturnType<CheerioAPI>;
const mangaCodes = new Set([
  "CGN004050",
  "CGN004110",
  "CGN004300",
  "CGN004260",
  "CGN004270",
  "CGN004210",
  "CGN004310",
  "JUV008010",
  "YAF010010",
]);
const formats: Record<string, "print" | "digital"> = {
  BB: "print",
  BC: "print",
  DG: "digital",
};
const statuses: Record<string, ReleaseCandidate["status"]> = {
  "01": "cancelled",
  "02": "scheduled",
  "03": "delayed",
  "04": "released",
};

function value(node: Nodes, names: string) {
  return node.children(names).first().text().trim();
}
function titleText(title: Nodes) {
  const full = value(title, "TitleText,b203");
  if (full) return full;
  const prefix = value(title, "TitlePrefix,b030");
  const rest = value(title, "TitleWithoutPrefix,b031");
  return prefix && rest ? prefix + " " + rest : "";
}
function validateXml(xml: string) {
  if (Buffer.byteLength(xml) > maxFeedBytes)
    throw Error("ONIX feed exceeds 8 MiB");
  const parser = new SaxesParser();
  let depth = 0,
    nodes = 0;
  parser.on("doctype", () => {
    throw Error("ONIX DTDs are unsupported");
  });
  parser.on("opentag", () => {
    if (++depth > 48 || ++nodes > 150000)
      throw Error("ONIX structure limit exceeded");
  });
  parser.on("closetag", () => {
    depth--;
  });
  parser.write(xml).close();
}
function publicationDate(
  raw: string,
): Pick<ReleaseCandidate, "date" | "precision"> {
  if (!raw) return { date: null, precision: null };
  if (!/^\d{4}(?:\d{2}){0,2}$/.test(raw))
    throw Error("Unsupported ONIX publication date");
  const date = [
    raw.slice(0, 4),
    raw.slice(4, 6) || "01",
    raw.slice(6) || "01",
  ].join("-");
  return {
    date: isoDay.parse(date),
    precision: raw.length === 8 ? "day" : raw.length === 6 ? "month" : "year",
  };
}
function officialLink(raw: string): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const allowed = [
      "www.viz.com",
      "viz.com",
      "www.simonandschuster.com",
      "www.simonandschuster.biz",
    ];
    if (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      allowed.includes(url.hostname) &&
      !url.search
    )
      return url.href;
  } catch {
    /* A feed can omit its public product link. */
  }
  return null;
}
function readProduct($: CheerioAPI, p: Nodes): ReleaseCandidate | null {
  const matches = (
    node: Nodes,
    names: string,
    field: string,
    accepted: string,
  ) => node.children(names).filter((_, el) => value($(el), field) === accepted);
  if (value(p, "NotificationType,a002") === "05")
    throw Error(
      "ONIX withdrawal requires reconciliation; previous catalog retained",
    );
  const publisher = matches(
    p,
    "Publisher,publisher",
    "PublishingRole,b291",
    "01",
  );
  if (
    publisher.length !== 1 ||
    !/^VIZ Media(?:,? LLC)?\.?$/i.test(value(publisher, "PublisherName,b081"))
  )
    return null;
  if (value(p, "CountryOfPublication,b083") !== "US") return null;
  const language = matches(p, "Language,language", "LanguageRole,b253", "01");
  if (language.length !== 1 || value(language, "LanguageCode,b252") !== "eng")
    return null;
  const subjects = matches(
    p,
    "Subject,subject",
    "SubjectSchemeIdentifier,b067",
    "10",
  ).add(
    matches(
      p,
      "MainSubject,mainsubject",
      "MainSubjectSchemeIdentifier,b191",
      "10",
    ),
  );
  const codes = [
    value(p, "BASICMainSubject,b064"),
    ...subjects.toArray().map((el) => value($(el), "SubjectCode,b069")),
  ];
  if (!codes.some((code) => mangaCodes.has(code))) return null;
  if (!["01", "02", "03"].includes(value(p, "NotificationType,a002")))
    return null;
  const format = formats[value(p, "ProductForm,b012")];
  if (!format) return null;
  const productId = value(p, "RecordReference,a001");
  if (!productId)
    throw Error("VIZ product is missing its ONIX record reference");
  const title =
    titleText(matches(p, "Title,title", "TitleType,b202", "01").first()) ||
    value(p, "DistinctiveTitle,b028");
  const seriesNode = p.children("Series,series");
  if (seriesNode.length > 1) throw Error("Ambiguous VIZ series association");
  const series =
    value(seriesNode, "TitleOfSeries,b018") ||
    titleText(
      matches(seriesNode, "Title,title", "TitleType,b202", "01").first(),
    ) ||
    title;
  const seriesKey = seriesNode
    .children("SeriesIdentifier,seriesidentifier")
    .first();
  const stableId = value(seriesKey, "IDValue,b244");
  const seriesId = stableId
    ? JSON.stringify([
        value(seriesKey, "SeriesIDType,b273"),
        value(seriesKey, "IDTypeName,b233"),
        stableId,
      ])
    : "record:" + productId;
  const identifiers = matches(
    p,
    "ProductIdentifier,productidentifier",
    "ProductIDType,b221",
    "15",
  );
  const isbns = new Set(
    identifiers.toArray().map((el) => value($(el), "IDValue,b244")),
  );
  if (isbns.size > 1)
    throw Error("VIZ product has conflicting ISBN-13 identifiers");
  const code = [...isbns][0];
  if (code && !isbn.safeParse(code).success)
    throw Error("VIZ product has an invalid ISBN-13");
  const websites = p.children("ProductWebsite,productwebsite").toArray();
  const sourceUrl =
    websites
      .map((el) => officialLink(value($(el), "ProductWebsiteLink,f123")))
      .find(Boolean) ?? null;
  const status = statuses[value(p, "PublishingStatus,b394")] ?? "unknown";
  const date = publicationDate(value(p, "PublicationDate,b003"));
  return candidate.parse({
    seriesId,
    productId,
    publisher: "VIZ",
    series,
    title,
    format,
    edition: value(p, "EditionStatement,b058") || "Publisher edition",
    language: "en",
    market: "US",
    isbn: code || null,
    number: value(seriesNode, "NumberWithinSeries,b019") || null,
    sourceUrl,
    coverUrl: null,
    description: null,
    ...date,
    ...((status === "delayed" || status === "cancelled") &&
      date.date === null && { dateWithdrawn: true }),
    dateKind: "publication",
    status,
  });
}
export function parseVizOnix(xml: string) {
  validateXml(xml);
  const $ = load(xml, { xml: true });
  const root = $.root().children("ONIXMessage,ONIXmessage");
  if (root.length !== 1 || root.attr("release") !== "2.1")
    throw Error("Expected ONIX for Books 2.1");
  const products = root.children("Product,product");
  if (!products.length) throw Error("ONIX message has no product records");
  const data: ReleaseCandidate[] = [];
  const ids = new Set<string>();
  products.each((_, el) => {
    const row = readProduct($, $(el));
    if (!row) return;
    if (ids.has(row.productId)) throw Error("Duplicate VIZ record reference");
    ids.add(row.productId);
    data.push(row);
  });
  return { data, skipped: products.length - data.length };
}
export function createVizOnix(file: string): MetadataProvider {
  return {
    id: "viz-onix",
    version: "3",
    capabilities: new Set(["getCalendar"]),
    async getCalendar(range) {
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxFeedBytes)
          throw Error("ONIX source must be a regular file of at most 8 MiB");
        const buffer = Buffer.alloc(stat.size);
        let used = 0;
        while (used < buffer.length) {
          const r = await handle.read(buffer, used, buffer.length - used);
          if (!r.bytesRead) throw Error("ONIX file changed while reading");
          used += r.bytesRead;
        }
        const after = await handle.stat();
        if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
          throw Error("ONIX file changed while reading");
        const result = parseVizOnix(
          new TextDecoder("utf-8", { fatal: true }).decode(buffer),
        );
        const digest = createHash("sha256").update(buffer).digest("hex");
        return {
          data: result.data.filter(
            (r) => !r.date || (r.date >= range.from && r.date <= range.to),
          ),
          sourceUrl: "urn:sha256:" + digest,
          fetchedAt: new Date().toISOString(),
          warnings: result.skipped
            ? [
                result.skipped +
                  " out-of-scope or unsupported ONIX records skipped",
              ]
            : [],
        };
      } finally {
        await handle.close();
      }
    },
  };
}
