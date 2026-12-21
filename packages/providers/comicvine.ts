import { unescape as decodePercent } from "node:querystring";
import { z } from "zod";
import type { MetadataProvider, ProviderResult } from "./index";
import { ProviderTransport, type Cache, type Cached } from "./transport";

const origin = "https://comicvine.gamespot.com";
const resource = "/api/search/";
const searchDelay = 19_000;
const record = z.object({
  id: z.number().int().positive().safe(),
  name: z.string().trim().min(1).max(600),
  site_detail_url: z.string().max(2048),
});
const envelope = z.object({
  status_code: z.number().int(),
  number_of_total_results: z.number().int().nonnegative().optional(),
  results: z.unknown(),
});

export type ComicVineSeries = {
  seriesId: string;
  title: string;
  sourceUrl: string;
};
interface SearchProvider extends MetadataProvider {
  searchSeries(query: string): Promise<ProviderResult<ComicVineSeries[]>>;
}
type Options = {
  apiKey?: string;
  cache: Cache;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};
class ResourceThrottled extends Error {}

// Decode even when another part of the string contains a literal or malformed percent escape.
function containsKey(value: string, key: string) {
  if (value.includes(key)) return true;
  if (value.includes("%") && decodePercent(value).includes(key)) return true;
  return (
    key.includes(" ") && decodePercent(value.replaceAll("+", " ")).includes(key)
  );
}

function checkPublic(value: string, key: string) {
  if (containsKey(value, key))
    throw Error("Comic Vine returned an unsafe response");
}

// Conditional headers can reflect credentials, including from an older cached response.
function filterValidators(item: Cached, key: string): Cached {
  const safe = (value: string | null) =>
    value && containsKey(value, key) ? null : value;
  return { ...item, etag: safe(item.etag), modified: safe(item.modified) };
}

function parseSearch(body: string, key: string) {
  checkPublic(body, key);
  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch {
    throw Error("Invalid Comic Vine JSON");
  }
  const result = envelope.safeParse(input);
  if (!result.success) throw Error("Invalid Comic Vine search envelope");
  if (result.data.status_code === 107)
    throw new ResourceThrottled("Comic Vine search quota exceeded");
  if (result.data.status_code !== 1)
    throw Error(
      "Comic Vine rejected the request (code " + result.data.status_code + ")",
    );
  const rows = z.array(record).max(20).safeParse(result.data.results);
  if (!rows.success) throw Error("Invalid Comic Vine search results");
  const ids = new Set<number>();
  for (const r of rows.data) {
    // JSON escapes can hide a key from the raw-body check.
    checkPublic(r.name, key);
    checkPublic(r.site_detail_url, key);
    let u: URL;
    try {
      u = new URL(r.site_detail_url);
    } catch {
      throw Error("Invalid Comic Vine volume URL");
    }
    checkPublic(u.href, key);
    if (
      u.origin !== origin ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      !new RegExp("^/[^/]+/4050-" + r.id + "/?$").test(u.pathname) ||
      ids.has(r.id)
    ) {
      throw Error("Invalid Comic Vine volume identity");
    }
    ids.add(r.id);
  }
  return {
    status_code: 1,
    number_of_total_results: result.data.number_of_total_results,
    results: rows.data,
  };
}

export function createComicVine({
  apiKey,
  cache,
  fetcher = fetch,
  sleep,
}: Options): SearchProvider | undefined {
  const key = apiKey?.trim();
  if (!key) return undefined;
  let resumeAt = 0;
  const guarded: Cache = {
    get: async (url) => {
      const item = await cache.get(url);
      if (!item || containsKey(item.body, key)) return undefined;
      return filterValidators(item, key);
    },
    put: async (url, item) => {
      const entry = filterValidators(item, key);
      if (new URL(url).pathname === resource) {
        // Keep only validated fields. Never persist the authenticated URL or upstream diagnostics.
        entry.body = JSON.stringify(parseSearch(item.body, key));
      }
      checkPublic(entry.body, key);
      await cache.put(url, entry);
    },
    retryAt: async (host) =>
      Math.max(resumeAt, (await cache.retryAt?.(host)) ?? 0),
    holdUntil: async (host, until) => {
      resumeAt = Math.max(resumeAt, until);
      await cache.holdUntil?.(host, until);
    },
  };
  const transport = new ProviderTransport({
    origin,
    cache: guarded,
    delay: searchDelay,
    sleep,
    fetcher: async (url, init) => {
      const request = new URL(String(url));
      if (request.origin !== origin) throw Error("Comic Vine origin rejected");
      if (request.pathname === resource) {
        if (Date.now() < resumeAt)
          throw Error("Comic Vine search is cooling down");
        request.searchParams.set("api_key", key);
      } else if (request.pathname !== "/robots.txt")
        throw Error("Comic Vine endpoint rejected");
      try {
        return await fetcher(request, init);
      } catch {
        throw Error("Comic Vine connection failed");
      }
    },
  });
  return {
    id: "comicvine",
    version: "1",
    capabilities: new Set(["searchSeries"]),
    async searchSeries(input) {
      const query = input.trim();
      if (!query || query.length > 200 || containsKey(query, key))
        throw Error("Invalid Comic Vine search query");
      const url = new URL(resource, origin);
      url.search = new URLSearchParams({
        resources: "volume",
        query,
        format: "json",
        limit: "20",
        field_list: "id,name,site_detail_url",
      }).toString();
      try {
        const { data, fetchedAt } = await transport.read(url.href, (body) =>
          parseSearch(body, key),
        );
        return {
          data: data.results.map((r) => ({
            seriesId: "4050-" + r.id,
            title: r.name,
            sourceUrl: r.site_detail_url,
          })),
          fetchedAt,
          sourceUrl: origin + "/api/",
          warnings:
            (data.number_of_total_results ?? 0) > data.results.length
              ? [
                  "Only the first 20 matches are shown. Refine your search for more specific results.",
                ]
              : [],
        };
      } catch (error) {
        if (error instanceof ResourceThrottled)
          await guarded.holdUntil!(origin, Date.now() + 3_600_000);
        if (error instanceof Error) checkPublic(error.message, key);
        throw error;
      }
    },
  };
}
