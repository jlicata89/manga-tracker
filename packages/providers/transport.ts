import robotsParser from "robots-parser";
export type Cached = {
  body: string;
  etag: string | null;
  modified: string | null;
  fetchedAt: number;
};
export type Cache = {
  retryAt?: (origin: string) => Promise<number>;
  holdUntil?: (origin: string, until: number) => Promise<void>;
  get: (url: string) => Promise<Cached | undefined>;
  put: (url: string, value: Cached) => Promise<void>;
};
type Settings = {
  origin: string;
  cache: Cache;
  ttl?: number;
  /** Maximum job sleep before rechecking a persisted deadline, never an early HTTP retry. */
  maxCooldownMs?: number;
  delay?: number;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};
const agent = "MangaTracker/0.1 (self-hosted English manga release calendar)";
function retryDeadline(header: string | null, now: number) {
  // Date.parse also accepts malformed delta values such as -1 and 1.5 as calendar dates.
  if (header && /^\d+$/.test(header)) {
    const deadline = now + Number(header) * 1000;
    if (Number.isFinite(new Date(deadline).getTime())) return deadline;
  } else if (header && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(header)) {
    const deadline = Date.parse(header);
    if (Number.isFinite(deadline)) return deadline;
  }
  return now + 60_000;
}
export class PublisherCooldown extends Error {
  constructor(
    readonly retryAt: number,
    reason = "Publisher requested backoff",
  ) {
    super(reason + " until " + new Date(retryAt).toISOString());
  }
}
export class ProviderTransport {
  private next = 0;
  private failures = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly maxCooldownMs: number;
  constructor(private settings: Settings) {
    this.maxCooldownMs = settings.maxCooldownMs ?? 86_400_000;
    if (!Number.isSafeInteger(this.maxCooldownMs) || this.maxCooldownMs < 1000)
      throw Error("Invalid publisher cooldown interval");
  }
  read<T>(
    url: string,
    parse: (body: string) => T,
    scheduledFor?: number,
  ): Promise<{ data: T; fetchedAt: string }> {
    const task = this.tail.then(() => this.readOne(url, parse, scheduledFor));
    this.tail = task.catch(() => {});
    return task;
  }
  private async readOne<T>(
    url: string,
    parse: (body: string) => T,
    scheduledFor?: number,
  ) {
    const target = new URL(url);
    if (
      target.origin !== this.settings.origin ||
      target.protocol !== "https:" ||
      target.username ||
      target.password
    )
      throw Error("Source URL outside allowlist");
    const robotsUrl = target.origin + "/robots.txt";
    const rules = await this.load(robotsUrl, (s) => s, true);
    const policy = robotsParser(robotsUrl, rules.data);
    if (policy.isAllowed(target.href, "MangaTracker") === false)
      throw Error("Publisher robots policy disallows this listing");
    const delay = Math.ceil((policy.getCrawlDelay("MangaTracker") ?? 0) * 1000);
    if (delay < 0 || !Number.isFinite(new Date(Date.now() + delay).getTime()))
      throw Error("Unsupported publisher crawl delay");
    this.next = Math.max(this.next, rules.fetchedAt + delay);
    const item = await this.load(
      target.href,
      parse,
      false,
      delay,
      scheduledFor,
    );
    return {
      data: item.data,
      fetchedAt: new Date(item.fetchedAt).toISOString(),
    };
  }
  private async load<T>(
    url: string,
    parse: (body: string) => T,
    robots: boolean,
    delay = 0,
    scheduledFor?: number,
  ) {
    const { cache } = this.settings;
    const old = await cache.get(url);
    if (old) {
      const expiresAt = old.fetchedAt + (this.settings.ttl ?? 86400000);
      if (Date.now() < expiresAt) {
        if (scheduledFor !== undefined && old.fetchedAt < scheduledFor)
          throw new PublisherCooldown(
            expiresAt,
            "Scheduled listing revalidation deferred",
          );
        return { data: parse(old.body), fetchedAt: old.fetchedAt };
      }
    }
    const retryAt = (await cache.retryAt?.(this.settings.origin)) ?? 0;
    this.next = Math.max(this.next, retryAt);
    const ms = Math.max(0, this.next - Date.now());
    // Limit how long the worker goes without rechecking its durable limit. A recheck must
    // not send another request before the publisher's actual Retry-After deadline.
    if (ms > this.maxCooldownMs)
      throw new PublisherCooldown(
        this.next - ms + this.maxCooldownMs,
        "Publisher requested backoff until " +
          new Date(this.next).toISOString() +
          ". Job sleep capped",
      );
    if (retryAt > Date.now() || (this.failures >= 3 && ms > 0) || ms > 30000)
      throw new PublisherCooldown(this.next);
    if (ms)
      await (
        this.settings.sleep ?? ((n) => new Promise((r) => setTimeout(r, n)))
      )(ms);
    const headers: Record<string, string> = { "User-Agent": agent };
    if (old?.etag) headers["If-None-Match"] = old.etag;
    if (old?.modified) headers["If-Modified-Since"] = old.modified;
    try {
      // Even an immediate connection failure consumes this host's request slot.
      const spacing = Math.max(delay, this.settings.delay ?? 3000);
      this.next = Date.now() + spacing;
      const res = await (this.settings.fetcher ?? fetch)(url, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
      this.next = Date.now() + spacing;
      if (res.status === 429 || res.status === 503) {
        this.next = Math.max(
          this.next,
          retryDeadline(res.headers.get("retry-after"), Date.now()),
        );
        await cache.holdUntil?.(this.settings.origin, this.next);
        const notice =
          this.next - Date.now() > this.maxCooldownMs
            ? ". Job sleep capped at " +
              this.maxCooldownMs / 1000 +
              " seconds. Publisher backoff until " +
              new Date(this.next).toISOString()
            : "";
        throw Error(
          "Publisher temporarily unavailable (" + res.status + ")" + notice,
        );
      }
      let body: string;
      if (res.status === 304 && old) body = old.body;
      else if (robots && res.status === 404) body = "";
      else {
        if (!res.ok) throw Error("Publisher HTTP " + res.status);
        if (!res.body) throw Error("Empty provider response");
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        const reader = res.body.getReader();
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          bytes += r.value.byteLength;
          if (bytes > 4000000) {
            await reader.cancel();
            throw Error("Publisher response too large");
          }
          chunks.push(r.value);
        }
        body = Buffer.concat(chunks).toString("utf8");
        if (robots && /<html|<!doctype html/i.test(body))
          throw Error("Unrecognized robots response");
      }
      const data = parse(body);
      const fetchedAt = Date.now();
      await cache.put(url, {
        body,
        etag:
          res.headers.get("etag") ??
          (res.status === 304 ? old?.etag : null) ??
          null,
        modified:
          res.headers.get("last-modified") ??
          (res.status === 304 ? old?.modified : null) ??
          null,
        fetchedAt,
      });
      this.failures = 0;
      return { data, fetchedAt };
    } catch (e) {
      this.failures++;
      if (cache.retryAt)
        this.next = Math.max(
          this.next,
          await cache.retryAt(this.settings.origin),
        );
      if (this.failures >= 3)
        this.next = Math.max(this.next, Date.now() + 900000);
      throw e;
    }
  }
}
