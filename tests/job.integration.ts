import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Queue, QueueEvents, Worker } from "bullmq";
import pg from "pg";
import { redisConnection } from "../packages/config";
import type { MetadataProvider, ReleaseCandidate } from "../packages/providers";
import { ProviderTransport } from "../packages/providers/transport";

test(
  "a replacement worker retries the same sync job, retains tracking and records the final outcome",
  { timeout: 45000 },
  async (t) => {
    const suffix = randomUUID().replaceAll("-", "");
    const schema = "verify_jobs_" + suffix;
    const name = "verify-sync-" + suffix;
    const url = new URL(process.env.DATABASE_URL!);
    const admin = new pg.Client({ connectionString: url.href });
    await admin.connect();
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.href;
    const { pool } = await import("../packages/db");
    const connection = redisConnection();
    const queue = new Queue(name, { connection });
    const events = new QueueEvents(name, { connection });
    const workers: Worker[] = [];
    t.after(async () => {
      try {
        await Promise.all(workers.map((w) => w.close()));
        await events.close();
        // This randomly named queue belongs to this test alone.
        await queue.obliterate();
      } finally {
        await queue.close();
        await pool.end();
        try {
          await admin.query("DROP SCHEMA " + schema + " CASCADE");
        } finally {
          await admin.end();
        }
      }
    });
    execFileSync(
      process.execPath,
      ["--import", "tsx", "packages/db/migrate.ts"],
      { timeout: 15000 },
    );
    const { catalogProcessor } = await import("../apps/worker/process");
    const { ingest } = await import("../packages/db/catalog");
    const release: ReleaseCandidate = {
      seriesId: "fixture-series",
      productId: "fixture-book",
      series: "Fixture series",
      title: "Fixture series Vol. 1",
      publisher: "Fixture Press",
      language: "en",
      market: "US",
      edition: "standard",
      format: "print",
      number: "1",
      isbn: null,
      date: "2028-01-10",
      precision: "day",
      dateKind: "publication",
      status: "scheduled",
      sourceUrl: "https://example.org/fixture",
      coverUrl: null,
      description: null,
    };
    const source = "fixture-calendar";
    const id = await ingest(source, "1", release, "2027-01-01T00:00:00Z");
    await pool.query(
      "INSERT INTO manual_tracking(release_id,status) VALUES($1,'owned')",
      [id],
    );
    const readState = async () =>
      (
        await pool.query(
          "SELECT r.release_date, m.status FROM releases r JOIN manual_tracking m ON m.release_id=r.id WHERE r.id=$1",
          [id],
        )
      ).rows[0];

    const offline: MetadataProvider = {
      id: source,
      version: "1",
      capabilities: new Set(["getCalendar"]),
      async getCalendar() {
        throw Error("Fixture source unavailable");
      },
    };
    const recovered: MetadataProvider = {
      ...offline,
      async getCalendar() {
        return {
          data: [{ ...release, date: "2028-01-24" }],
          fetchedAt: "2027-01-02T00:00:00Z",
          sourceUrl: "https://example.org/calendar",
          warnings: ["1 out-of-scope record skipped"],
        };
      },
    };
    const denied: MetadataProvider = {
      ...offline,
      id: "fixture-denied",
      async getCalendar() {
        throw Error("Publisher HTTP 403");
      },
    };
    function workerFor(...providers: MetadataProvider[]) {
      const worker = new Worker(name, catalogProcessor(providers), {
        connection,
        autorun: false,
      });
      workers.push(worker);
      return worker;
    }
    await events.waitUntilReady();
    const options = {
      attempts: 2,
      backoff: { type: "exponential", delay: 1000 },
      deduplication: { id: "sync-" + source },
    };
    const job = await queue.add(source, {}, options);
    const duplicate = await queue.add(source, {}, options);
    assert.equal(duplicate.id, job.id);
    const first = workerFor(offline);
    const failed = once(first, "failed", {
      signal: AbortSignal.timeout(10000),
    });
    // Stop fetching immediately after the failed attempt so a different worker
    // must consume the delayed retry, even on a heavily loaded CI host.
    first.once("failed", () => {
      void first.pause(true);
    });
    const firstRun = first.run();
    await failed;
    await first.close();
    await firstRun;
    assert.deepEqual(await readState(), {
      release_date: "2028-01-10",
      status: "owned",
    });
    const history = async (jobId: string | undefined) =>
      (
        await pool.query(
          "SELECT state, attempts, detail FROM job_runs WHERE id=$1",
          [jobId],
        )
      ).rows[0];
    assert.deepEqual(await history(job.id), {
      state: "failed",
      attempts: 1,
      detail: "Fixture source unavailable",
    });
    const { providerCache } = await import("../packages/db/provider-cache");
    const origin = "https://cooldown.example.test";
    const requestTimes: number[] = [];
    const throttled: MetadataProvider = {
      ...recovered,
      id: "fixture-cooldown",
      async getCalendar(range) {
        // Construct a fresh transport on every activation. Only persisted
        // provider state can carry Retry-After across these calls.
        const transport = new ProviderTransport({
          origin,
          cache: providerCache,
          delay: 0,
          fetcher: async (url) => {
            if (String(url).endsWith("/robots.txt")) return new Response("");
            requestTimes.push(Date.now());
            return requestTimes.length === 1
              ? new Response("", {
                  status: 429,
                  headers: { "Retry-After": "3" },
                })
              : new Response("OK");
          },
        });
        await transport.read(origin + "/calendar", String);
        return recovered.getCalendar!(range);
      },
    };
    const ambiguousReleases = ["one", "two"].map((suffix) => ({
      ...release,
      productId: "volume-" + "long-publisher-slug-".repeat(10) + suffix,
    }));
    const ambiguous: MetadataProvider = {
      ...recovered,
      id: "fixture-ambiguous",
      async getCalendar() {
        return {
          data: ambiguousReleases,
          fetchedAt: "2027-01-02T00:00:00Z",
          sourceUrl: "https://example.org/calendar",
          warnings: [],
        };
      },
    };
    const second = workerFor(recovered, denied, throttled, ambiguous);
    const finished = job.waitUntilFinished(events, 10000);
    const secondRun = second.run();
    try {
      await finished;
      assert.equal((await queue.getJob(job.id!))?.progress, 100);
      assert.deepEqual(await history(job.id), {
        state: "completed",
        attempts: 2,
        detail: "1 edition releases checked. 1 out-of-scope record skipped",
      });
      assert.deepEqual(await readState(), {
        release_date: "2028-01-24",
        status: "owned",
      });
      await t.test(
        "job history retains every ambiguous product identifier",
        async () => {
          for (const row of ambiguousReleases) {
            const observed = "2027-01-01T00:00:00Z";
            await ingest(ambiguous.id, "1", row, observed);
            const duplicate = await ingest(
              ambiguous.id,
              "1",
              {
                ...row,
                productId: row.productId + "-other",
                edition: "variant",
              },
              observed,
            );
            // Reproduce a legacy duplicate under two edition labels.
            await pool.query("UPDATE releases SET source_id=$2 WHERE id=$1", [
              duplicate,
              row.productId,
            ]);
          }
          const syncJob = await queue.add(ambiguous.id, {});
          await syncJob.waitUntilFinished(events, 10000);
          const run = await history(syncJob.id);
          assert.equal(run.state, "completed");
          for (const row of ambiguousReleases) {
            assert.ok(
              run.detail.includes(
                `Reconcile duplicate ${ambiguous.id} product ${row.productId} (print)`,
              ),
            );
          }
        },
      );

      const accessDenied = await queue.add(denied.id, {}, { attempts: 4 });
      await assert.rejects(
        accessDenied.waitUntilFinished(events, 10000),
        /Publisher HTTP 403/,
      );
      assert.deepEqual(await history(accessDenied.id), {
        state: "failed",
        attempts: 1,
        detail: "Publisher HTTP 403",
      });
      await t.test(
        "a persisted publisher cooldown defers the same job without consuming a retry",
        async () => {
          const delayed = once(events, "delayed", {
            signal: AbortSignal.timeout(10000),
          });
          const limited = await queue.add(throttled.id, {}, { attempts: 2 });
          const [event] = await delayed;
          assert.equal(event.jobId, limited.id);
          const retryAt = await providerCache.retryAt!(origin);
          assert.equal(requestTimes.length, 1);
          assert.equal((await queue.getJob(limited.id!))?.attemptsMade, 1);
          assert.deepEqual(await history(limited.id), {
            state: "delayed",
            attempts: 1,
            detail:
              "Publisher requested backoff until " +
              new Date(retryAt).toISOString(),
          });
          await limited.waitUntilFinished(events, 10000);
          assert.equal(requestTimes.length, 2);
          assert.ok(requestTimes[1] >= retryAt);
          assert.equal((await history(limited.id)).attempts, 2);
        },
      );
      const health = await queue.add("catalog-health", {});
      await health.waitUntilFinished(events, 10000);
      assert.equal((await history(health.id)).state, "completed");
    } finally {
      await second.close();
      await secondRun;
    }
  },
);
