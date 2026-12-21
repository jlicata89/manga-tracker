import { test } from "node:test";
import assert from "node:assert/strict";
import { createComicVine } from "../packages/providers/comicvine";
import type { Cache, Cached } from "../packages/providers/transport";

const key = "synthetic-fixture-key";
const row = {
  id: 99,
  name: "Winter Shelf",
  site_detail_url: "https://comicvine.gamespot.com/winter-shelf/4050-99/",
};
const envelope = (results: unknown) => ({
  status_code: 1,
  number_of_total_results: 25,
  results,
});
function setup(responses: Response[], rules = "User-agent: *\nAllow: /") {
  const saved = new Map<string, Cached>(),
    urls: URL[] = [],
    headers: Headers[] = [],
    waits: number[] = [];
  let backoff = 0;
  const cache: Cache = {
    get: async (url) => saved.get(url),
    put: async (url, value) => {
      saved.set(url, value);
    },
    retryAt: async () => backoff,
    holdUntil: async (_, time) => {
      backoff = time;
    },
  };
  const options = {
    apiKey: key,
    cache,
    fetcher: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert.equal(init?.redirect, "error");
      const url = new URL(String(input));
      urls.push(url);
      headers.push(new Headers(init?.headers));
      if (url.pathname === "/robots.txt") return new Response(rules);
      const next = responses.shift();
      if (!next) throw Error("Unexpected URL " + url);
      return next;
    },
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
  return {
    provider: createComicVine(options)!,
    options,
    saved,
    urls,
    headers,
    waits,
    backoff: () => backoff,
  };
}

test("Comic Vine requires an explicit key and advertises supplemental search only", () => {
  const { options, provider, urls } = setup([]);
  assert.equal(createComicVine({ ...options, apiKey: " " }), undefined);
  assert.deepEqual([...provider.capabilities], ["searchSeries"]);
  assert.equal(provider.getCalendar, undefined);
  assert.equal(urls.length, 0);
});

test("authenticated search preserves volume identity and attribution, caches only validated public fields", async () => {
  const { provider, saved, urls, waits } = setup([
    Response.json(envelope([{ ...row, private_extra: "do-not-cache" }])),
  ]);
  const result = await provider.searchSeries("  Winter Shelf  ");
  assert.deepEqual(result.data, [
    { seriesId: "4050-99", title: row.name, sourceUrl: row.site_detail_url },
  ]);
  assert.ok(Date.parse(result.fetchedAt));
  assert.equal(result.warnings.length, 1);
  assert.equal(urls.length, 2);
  assert.equal(urls[0].search, "");
  assert.equal(urls[1].searchParams.get("api_key"), key);
  assert.equal(urls[1].searchParams.get("resources"), "volume");
  assert.equal(urls[1].searchParams.get("query"), "Winter Shelf");
  assert.ok(waits[0] > 18000);
  assert.deepEqual(
    (await provider.searchSeries("Winter Shelf")).data,
    result.data,
  );
  assert.equal(urls.length, 2);
  const dump = JSON.stringify([...saved]);
  assert.ok(!dump.includes(key));
  assert.ok(!dump.includes("do-not-cache"));
  assert.ok(!JSON.stringify(result).includes(key));
});

test("denied robots policy sends no credentials and external URLs fail validation", async () => {
  const denied = setup([], "User-agent: *\nDisallow: /api/");
  await assert.rejects(denied.provider.searchSeries("sample"), /robots/);
  assert.equal(denied.urls.length, 1);
  assert.equal(denied.urls[0].search, "");
  const bad = setup([
    Response.json(
      envelope([
        {
          ...row,
          site_detail_url: "https://unrelated.example/winter/4050-99/",
        },
      ]),
    ),
  ]);
  await assert.rejects(bad.provider.searchSeries("sample"), /identity/);
  assert.equal(bad.saved.size, 1);
});
test("application quota survives a provider restart and network error URLs are redacted", async () => {
  const limited = setup([Response.json({ status_code: 107, results: [] })]);
  await assert.rejects(limited.provider.searchSeries("sample"), /quota/);
  assert.ok(limited.backoff() > Date.now() + 3500000);
  await assert.rejects(
    createComicVine(limited.options)!.searchSeries("another"),
    /backoff/,
  );
  assert.equal(limited.urls.length, 2);
  const broken = setup([]);
  await assert.rejects(
    broken.provider.searchSeries("sample"),
    (e: Error) =>
      e.message === "Comic Vine connection failed" && !e.message.includes(key),
  );
});

test("raw, JSON-escaped and percent-encoded key echoes never reach results or the cache", async () => {
  const encoded = key.replace("s", "%73");
  const named = JSON.stringify(envelope([{ ...row, name: "echo " + key }]));
  for (const body of [
    named,
    named.replace(key, "\\u0073" + key.slice(1)),
    named.replace(key, "50% " + encoded),
    JSON.stringify(
      envelope([
        {
          ...row,
          site_detail_url: row.site_detail_url.replace("winter-shelf", encoded),
        },
      ]),
    ),
  ]) {
    const { provider, saved } = setup([new Response(body)]);
    await assert.rejects(provider.searchSeries("sample"), {
      message: "Comic Vine returned an unsafe response",
    });
    assert.equal(saved.size, 1);
    assert.ok(saved.has("https://comicvine.gamespot.com/robots.txt"));
  }
  const { provider, urls } = setup([]);
  await assert.rejects(
    provider.searchSeries(encoded),
    /Invalid Comic Vine search query/,
  );
  assert.equal(urls.length, 0);
});

test("Comic Vine filters sensitive validators on write and on legacy cache reads", async () => {
  const modified = "Sat, 01 Nov 2025 00:00:00 GMT";
  const encoded = key.replace("s", "%73");
  const { provider, saved, headers } = setup([
    Response.json(envelope([row]), {
      headers: { etag: key, "last-modified": encoded },
    }),
    Response.json(envelope([row]), {
      headers: { etag: '"valid"', "last-modified": modified },
    }),
    new Response(null, { status: 304 }),
  ]);
  const first = await provider.searchSeries("sample");
  const entry = [...saved.values()].find((v) => v.body.includes(row.name))!;
  assert.equal(entry.etag, null);
  assert.equal(entry.modified, null);
  Object.assign(entry, { fetchedAt: 0, etag: encoded, modified: key });
  assert.deepEqual((await provider.searchSeries("sample")).data, first.data);
  assert.equal(headers[2].has("If-None-Match"), false);
  assert.equal(headers[2].has("If-Modified-Since"), false);
  const clean = [...saved.values()].find((v) => v.body.includes(row.name))!;
  clean.fetchedAt = 0;
  assert.deepEqual((await provider.searchSeries("sample")).data, first.data);
  assert.equal(headers[3].get("If-None-Match"), '"valid"');
  assert.equal(headers[3].get("If-Modified-Since"), modified);
});

test("a key echoed by robots is never cached or permitted to authorize search", async () => {
  const { provider, saved, urls } = setup(
    [],
    "User-agent: *\nAllow: /\n# " + key,
  );
  await assert.rejects(provider.searchSeries("sample"), /unsafe response/);
  assert.equal(saved.size, 0);
  assert.equal(urls.length, 1);
});

test("a contaminated legacy search entry is refreshed without sending its validators", async () => {
  const { provider, saved, headers } = setup([
    Response.json(envelope([row])),
    Response.json(envelope([row])),
  ]);
  const first = await provider.searchSeries("sample");
  const entry = [...saved.values()].find((v) => v.body.includes(row.name))!;
  entry.body = JSON.stringify(envelope([{ ...row, name: key }]));
  entry.etag = '"legacy"';
  assert.deepEqual((await provider.searchSeries("sample")).data, first.data);
  assert.equal(headers[2].has("If-None-Match"), false);
  assert.ok(!JSON.stringify([...saved]).includes(key));
});
