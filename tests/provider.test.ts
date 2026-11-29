import test from "node:test";
import assert from "node:assert/strict";
import { isbn, isoDay } from "../packages/providers";
import {
  PublisherCooldown,
  ProviderTransport,
  type Cached,
} from "../packages/providers/transport";
test("edition claims validate calendar days and ISBN check digits", () => {
  assert.ok(isbn.safeParse("9780306406157").success);
  assert.ok(isbn.safeParse("9798217000166").success);
  assert.ok(!isbn.safeParse("4006381333931").success);
  assert.ok(!isbn.safeParse("0000000000000").success);
  assert.ok(!isbn.safeParse("9780306406158").success);
  assert.ok(!isoDay.safeParse("2026-02-30").success);
});
function mock(bodies: Response[]) {
  const entries = new Map<string, Cached>();
  const requests: string[] = [];
  return {
    requests,
    transport: new ProviderTransport({
      origin: "https://example.test",
      cache: {
        get: async (k) => entries.get(k),
        put: async (k, v) => {
          entries.set(k, v);
        },
      },
      delay: 0,
      fetcher: async (u) => {
        requests.push(String(u));
        return bodies.shift()!;
      },
    }),
  };
}
test("robots and validated responses are cached", async () => {
  const { transport, requests } = mock([
    new Response("User-agent: *\nAllow: /"),
    new Response('{"count":2}'),
  ]);
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await transport.read("https://example.test/books", JSON.parse)).data
        .count,
      2,
    );
  assert.equal(requests.length, 2);
});
test("a daily tick waits for a delayed fetch's cache expiry and reads the changed listing", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  const day = 86400000;
  const delay = 5 * 60000;
  t.mock.timers.enable({ apis: ["Date"], now: start + delay });
  const { transport, requests } = mock([
    new Response(""),
    new Response("first"),
    new Response(""),
    new Response("updated"),
  ]);
  const url = "https://example.test/calendar";
  assert.equal((await transport.read(url, String, start)).data, "first");
  const secondTick = start + day;
  t.mock.timers.setTime(secondTick);
  assert.equal((await transport.read(url, String)).data, "first");
  await assert.rejects(
    transport.read(url, String, secondTick),
    (e: unknown) =>
      e instanceof PublisherCooldown && e.retryAt === secondTick + delay,
  );
  assert.equal(requests.length, 2);
  t.mock.timers.setTime(secondTick + delay);
  assert.equal((await transport.read(url, String, secondTick)).data, "updated");
  // Replaying a later page of the same scheduled job reuses its refreshed listing.
  assert.equal((await transport.read(url, String, secondTick)).data, "updated");
  assert.equal(requests.length, 4);
});
test("disallowed URLs and hosts issue no catalog request", async () => {
  const { transport, requests } = mock([
    new Response("User-agent: *\nDisallow: /"),
  ]);
  await assert.rejects(
    transport.read("https://bad.test/", String),
    /allowlist/,
  );
  await assert.rejects(
    transport.read("https://example.test/books", String),
    /robots/,
  );
  assert.equal(requests.length, 1);
});
test("rate limits and schema failures do not replace good data", async () => {
  const { transport, requests } = mock([
    new Response(""),
    new Response("invalid"),
    new Response("", { status: 429, headers: { "Retry-After": "600" } }),
  ]);
  await assert.rejects(
    transport.read("https://example.test/books", JSON.parse),
  );
  await assert.rejects(
    transport.read("https://example.test/books", JSON.parse),
    /429/,
  );
  await assert.rejects(
    transport.read("https://example.test/books", JSON.parse),
    /backoff/,
  );
  assert.equal(requests.length, 3);
});
test("publisher Retry-After survives a fresh transport", async () => {
  const entries = new Map<string, Cached>();
  let retryAt = 0;
  let hits = 0;
  const config = {
    origin: "https://example.test",
    delay: 0,
    cache: {
      get: async (k: string) => entries.get(k),
      put: async (k: string, v: Cached) => {
        entries.set(k, v);
      },
      retryAt: async () => retryAt,
      holdUntil: async (_origin: string, t: number) => {
        retryAt = t;
      },
    },
    fetcher: async () =>
      ++hits === 1
        ? new Response("User-agent: *\nAllow: /")
        : new Response("", { status: 429, headers: { "retry-after": "600" } }),
  };
  await assert.rejects(
    new ProviderTransport(config).read("https://example.test/books", String),
    /429/,
  );
  await assert.rejects(
    new ProviderTransport(config).read("https://example.test/books", String),
    (error: unknown) =>
      error instanceof PublisherCooldown && error.retryAt === retryAt,
  );
  assert.equal(hits, 2);
});
