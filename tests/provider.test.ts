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
test("a failed connection still spaces the next queued request", async (t) => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const entries = new Map<string, Cached>();
  const attempts: number[] = [];
  const origin = "https://example.test";
  const transport = new ProviderTransport({
    origin,
    cache: {
      get: async (k) => entries.get(k),
      put: async (k, v) => {
        entries.set(k, v);
      },
    },
    sleep: async (ms) => {
      t.mock.timers.setTime(Date.now() + ms);
    },
    fetcher: async () => {
      attempts.push(Date.now() - now);
      if (attempts.length === 1)
        return new Response("User-agent: *\nCrawl-delay: 5");
      if (attempts.length === 2) throw Error("Connection failed");
      return new Response("recovered");
    },
  });
  const first = transport.read(origin + "/books", String);
  const next = transport.read(origin + "/more", String);
  await assert.rejects(first, /Connection failed/);
  assert.equal((await next).data, "recovered");
  assert.deepEqual(attempts, [0, 5000, 10000]);
});

test("invalid Retry-After values recover after fallback and HTTP dates retain their deadlines", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  for (const [header, delay] of [
    ["9".repeat(400), 60000],
    ["9000000000000", 60000],
    ["-1", 60000],
    ["1.5", 60000],
    [new Date(start + 120000).toUTCString(), 120000],
  ] as const) {
    t.mock.timers.setTime(start);
    const origin = "https://example.test";
    let held = 0;
    const entries = new Map<string, Cached>();
    const responses = [
      new Response(""),
      new Response("", { status: 503, headers: { "Retry-After": header } }),
      new Response("recovered"),
    ];
    const transport = new ProviderTransport({
      origin,
      cache: {
        get: async (k) => entries.get(k),
        put: async (k, v) => {
          entries.set(k, v);
        },
        holdUntil: async (_, until) => {
          held = until;
        },
        retryAt: async () => held,
      },
      delay: 0,
      fetcher: async () => responses.shift()!,
    });
    const read = () => transport.read(origin + "/books", String);
    await assert.rejects(read(), /503/);
    assert.equal(held, start + delay);
    await assert.rejects(
      read(),
      (e: unknown) => e instanceof PublisherCooldown && e.retryAt === held,
    );
    t.mock.timers.setTime(held);
    assert.equal((await read()).data, "recovered");
  }
});

test("an unrepresentable crawl delay blocks the listing without poisoning future robots checks", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const { transport, requests } = mock([
    new Response("User-agent: *\nCrawl-delay: 1e400"),
    new Response("User-agent: *\nAllow: /"),
    new Response("recovered"),
  ]);
  const read = () => transport.read("https://example.test/books", String);
  await assert.rejects(read(), /crawl delay/);
  assert.equal(requests.length, 1);
  t.mock.timers.setTime(start + 86400000);
  assert.equal((await read()).data, "recovered");
});

test("long publisher backoffs limit the job sleep without shortening the HTTP embargo", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let deadline = 0,
    calls = 0;
  const origin = "https://example.test";
  const settings = {
    origin,
    delay: 0,
    cache: {
      get: async () => undefined,
      put: async () => {},
      holdUntil: async (_: string, until: number) => {
        deadline = until;
      },
      retryAt: async () => deadline,
    },
    fetcher: async () => {
      calls++;
      return new Response("", {
        status: 429,
        headers: { "Retry-After": "100000000" },
      });
    },
  };
  const read = (maxCooldownMs?: number) =>
    new ProviderTransport({ ...settings, maxCooldownMs }).read(
      origin + "/books",
      String,
    );
  await assert.rejects(read(), /Job sleep capped at 86400/);
  assert.equal(deadline, start + 100000000000);
  await assert.rejects(
    read(),
    (e: unknown) =>
      e instanceof PublisherCooldown &&
      e.retryAt === start + 86400000 &&
      e.message.includes("capped"),
  );
  t.mock.timers.setTime(start + 86400000);
  await assert.rejects(
    read(3600000),
    (e: unknown) =>
      e instanceof PublisherCooldown &&
      e.retryAt === start + 86400000 + 3600000,
  );
  assert.equal(calls, 1);
});
