import { load } from "cheerio";
import { createVizOnix } from "./additional/viz-onix";
import {
  candidate,
  isbn,
  isoDay,
  type MetadataProvider,
  type ProviderResult,
  type ReleaseCandidate,
} from "./index";
import { ProviderTransport, type Cache } from "./transport";
const enabledSources = new Set(
  (process.env.PUBLISHER_SOURCES ?? "seven-seas,kodansha")
    .split(",")
    .map((s) => s.trim()),
);
export const sources = [
  {
    id: "seven-seas",
    name: "Seven Seas",
    url: "https://sevenseasentertainment.com/release-dates/",
    enabled: enabledSources.has("seven-seas"),
    note: "Historical and upcoming manga in the publisher’s release table.",
  },
  {
    id: "kodansha",
    name: "Kodansha",
    url: "https://kodansha.us/calendar/?type=manga",
    enabled: enabledSources.has("kodansha"),
    note: "Published and upcoming volumes in the US manga calendar.",
  },
  {
    id: "viz",
    name: "VIZ",
    url: "https://www.viz.com/calendar",
    enabled: false,
    note: "Automated indexing requires written consent. Add individual records manually.",
  },
  {
    id: "viz-onix",
    name: "VIZ distributor feed",
    url: "https://www.simonandschuster.biz/title_feed_request",
    enabled: enabledSources.has("viz-onix"),
    note: "Requires an approved US distributor ONIX 2.1 file mounted read-only in the worker.",
  },
  {
    id: "yen-press",
    name: "Yen Press",
    url: "https://yenpress.com/calendar",
    enabled: false,
    note: "Collector pending access review.",
  },
  {
    id: "dark-horse",
    name: "Dark Horse",
    url: "https://www.darkhorse.com/",
    enabled: false,
    note: "Collector pending access review.",
  },
] as const;
function clean(s: string) {
  return s.replace(/\s+/g, " ").trim();
}
function secureLink(raw: string | undefined, origin: string) {
  if (!raw) return null;
  try {
    const u = new URL(raw, origin);
    return u.origin === origin && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}
function names(title: string) {
  const match = title.match(
    /^(.*?)\s*,?\s+(?:Vol(?:ume)?\.?\s*)(\d+(?:\.\d+)?(?:[–-]\d+)?)\s*$/i,
  );
  return {
    series: match?.[1]?.replace(/,$/, "") || title,
    number: match?.[2] ?? null,
  };
}
function editionLabel(title: string) {
  return (
    title
      .match(
        /(?:omnibus|collector[’']?s edition|deluxe edition|box set|grimoire edition|special edition)/i,
      )?.[0]
      .toLowerCase() || "Publisher edition"
  );
}
const base = {
  language: "en",
  market: "US",
  precision: "day",
  dateKind: "publication",
  description: null,
  coverUrl: null,
  isbn: null,
} as const;
export function parseSevenSeasListing(html: string, archive = false) {
  const $ = load(html),
    out: ReleaseCandidate[] = [];
  const exclusions: NonNullable<
    ProviderResult<ReleaseCandidate[]>["exclusions"]
  > = [];
  const origin = "https://sevenseasentertainment.com";
  const covers = new Map<string, string>();
  $("a[href] img[src]").each((_, img) => {
    const a = $(img).closest("a");
    const link = secureLink(a.attr("href"), origin),
      src = secureLink($(img).attr("src"), origin);
    if (link && src) covers.set(link, src);
  });
  $("table tr").each((_, tr) => {
    const cells = $(tr).children("td");
    const category = clean(cells.eq(2).text());
    const excludedCategory = /^(?:light novel|novel|audiobook)s?$/i.test(
      category,
    );
    if (category !== "Manga" && !excludedCategory) return;
    const link = secureLink(cells.eq(1).find("a").attr("href"), origin);
    if (!link || !new URL(link).pathname.startsWith("/books/")) {
      if (excludedCategory) return;
      throw Error("Unexpected Seven Seas product link");
    }
    const title = clean(cells.eq(1).text()),
      path = new URL(link).pathname,
      format = /\[ebook\]/i.test(title) ? "digital" : "print";
    const titleLabel = title.match(/\((light novel|novel|audiobook)\)/i)?.[1];
    if (excludedCategory || titleLabel) {
      exclusions.push({
        productId: path,
        format,
        title,
        classification: titleLabel ?? category,
      });
      return;
    }
    const name = title.replace(/\s*\[ebook\]$/i, ""),
      parsed = names(name),
      date = isoDay.parse(clean(cells.eq(0).text()));
    const code = clean(cells.eq(3).text()).replace(/[-\s]/g, "");
    const volumeSuffix =
      name === title
        ? /-vol-\d+(?:-\d+)?\/$/
        : /-vol-\d+(?:-\d+)?(?:-ebook)?\/$/;
    out.push(
      candidate.parse({
        ...base,
        ...parsed,
        title,
        date,
        isbn: isbn.safeParse(code).success ? code : null,
        sourceUrl: link,
        coverUrl: covers.get(link) ?? null,
        publisher: "Seven Seas",
        format,
        edition: editionLabel(title),
        productId: path,
        seriesId: parsed.number ? path.replace(volumeSuffix, "/") : path,
        status: archive ? "released" : "scheduled",
      }),
    );
  });
  if (!out.length && !exclusions.length)
    throw Error("No recognized manga rows in Seven Seas listing");
  return { data: out, exclusions };
}
export function parseSevenSeas(html: string, archive = false) {
  return parseSevenSeasListing(html, archive).data;
}
export function parseKodansha(html: string) {
  const $ = load(html),
    out: ReleaseCandidate[] = [];
  const origin = "https://kodansha.us";
  $(".release-calendar__week").each((_, section) => {
    const el = $(section);
    const header = clean(el.find("h2").text());
    const m = header.match(
      /^(Published on|Releasing)\s+([A-Z][a-z]+)\.? (\d{1,2}), (\d{4})$/,
    );
    if (!m) throw Error("Unrecognized Kodansha date header");
    const month =
      [
        "Jan",
        "Feb",
        "Mar",
        "Apr",
        "May",
        "Jun",
        "Jul",
        "Aug",
        "Sep",
        "Oct",
        "Nov",
        "Dec",
      ].indexOf(m[2].slice(0, 3)) + 1;
    const date = isoDay.parse(
      m[4] + "-" + String(month).padStart(2, "0") + "-" + m[3].padStart(2, "0"),
    );
    el.find("article").each((_, article) => {
      const a = $(article);
      const link = secureLink(
        a.find(".release-calendar__item-link").attr("href"),
        origin,
      );
      if (!link) throw Error("Missing Kodansha release link");
      const path = new URL(link).pathname;
      const seriesId = path.match(/^\/series\/[^/]+\//)?.[0] || path;
      const title = clean(a.find("h3").text()),
        parsed = names(title);
      const img = a.find("img");
      const alt = clean(img.attr("alt") || "");
      const series = alt.includes(" - ") ? alt.split(" - ")[0] : parsed.series;
      const formats = a
        .find(".release-calendar__item-badge")
        .map((_, el) => clean($(el).text()).toLowerCase())
        .get()
        .filter((x) => ["digital", "print"].includes(x));
      for (const format of new Set(formats.length ? formats : ["unknown"]))
        out.push(
          candidate.parse({
            ...base,
            ...parsed,
            series,
            title,
            seriesId,
            productId: path,
            publisher: "Kodansha",
            format,
            edition: editionLabel(title),
            date,
            status: m[1] === "Published on" ? "released" : "scheduled",
            sourceUrl: link,
            coverUrl: secureLink(
              img.attr("src"),
              "https://production.image.azuki.co",
            ),
          }),
        );
    });
  });
  if (!out.length)
    throw Error("No recognized manga volumes in Kodansha listing");
  return out;
}
export function createPublishers(cache: Cache): MetadataProvider[] {
  return sources
    .filter((s) => s.enabled)
    .map((s): MetadataProvider => {
      if (s.id === "viz-onix") return createVizOnix("/feeds/viz.xml");
      const transport = new ProviderTransport({
        origin: new URL(s.url).origin,
        cache,
      });
      return {
        id: s.id,
        version: s.id === "seven-seas" ? "4" : "2",
        capabilities: new Set(["getCalendar"] as const),
        async getCalendar(range, cursor, scheduledFor) {
          const archive = s.id === "seven-seas" && cursor === "archive";
          const url = archive
            ? "https://sevenseasentertainment.com/release-dates/archive/"
            : s.url;
          const result = await transport.read(
            url,
            (html) =>
              s.id === "kodansha"
                ? { data: parseKodansha(html), exclusions: [] }
                : parseSevenSeasListing(html, archive),
            scheduledFor,
          );
          return {
            fetchedAt: result.fetchedAt,
            exclusions: result.data.exclusions,
            sourceUrl: url,
            warnings: [],
            cursor: s.id === "seven-seas" && !archive ? "archive" : undefined,
            data: result.data.data.filter(
              (r) => !r.date || (r.date >= range.from && r.date <= range.to),
            ),
          };
        },
      };
    });
}
