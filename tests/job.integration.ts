import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Queue, QueueEvents, Worker } from "bullmq";
import pg from "pg";
import { redisConnection } from "../packages/config";
import type { MetadataProvider, ReleaseCandidate } from "../packages/providers";
import {
  ProviderTransport,
  PublisherCooldown,
} from "../packages/providers/transport";
import { parseSevenSeasListing } from "../packages/providers/publishers";
import { parseVizOnix } from "../packages/providers/additional/viz-onix";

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
    const { sync } = await import("../apps/worker/sync");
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
    await t.test(
      "manual syncs deduplicate without reusing numeric IDs from a restored history",
      async () => {
        const { enqueuePublisherSync } = await import("../apps/api/routes");
        await pool.query(
          "INSERT INTO job_runs(id,source,state) VALUES('1','old-source','completed')",
        );
        const manual = await enqueuePublisherSync(queue, source);
        assert.match(manual.id!, /^sync-[0-9a-f-]{36}$/);
        assert.equal((await enqueuePublisherSync(queue, source)).id, manual.id);
        // Run the real worker against the fixture, then check a new enqueue can proceed.
        const consumer = workerFor({
          ...recovered,
          async getCalendar() {
            return {
              data: [],
              fetchedAt: "2026-12-01T00:00:00Z",
              sourceUrl: "https://example.org/empty",
              warnings: [],
            };
          },
        });
        const completed = manual.waitUntilFinished(events, 10000);
        const run = consumer.run();
        try {
          await completed;
        } finally {
          await consumer.close();
          await run;
        }
        const next = await enqueuePublisherSync(queue, source);
        assert.notEqual(next.id, manual.id);
        await next.remove();
        const retained = await pool.query(
          "SELECT source,state FROM job_runs WHERE id='1'",
        );
        assert.deepEqual(retained.rows, [
          { source: "old-source", state: "completed" },
        ]);
      },
    );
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
    const scheduledTicks: (number | undefined)[] = [];
    const daily: MetadataProvider = {
      ...recovered,
      id: "fixture-daily",
      async getCalendar(range, cursor, scheduledFor) {
        scheduledTicks.push(scheduledFor);
        if (scheduledTicks.length === 1)
          throw new PublisherCooldown(Date.now() + 100);
        return recovered.getCalendar!(range, cursor);
      },
    };
    const second = workerFor(recovered, denied, throttled, ambiguous, daily);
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
      const listingUrl = "https://sevenseasentertainment.com/release-dates/";
      const row = (key: string, title: string, date: string, isbn = "") =>
        `<tr><td>${date}</td><td><a href="/books/${key}/">${title}</a></td><td>Manga</td><td>${isbn}</td></tr>`;
      const runListing = (rows: string, observed: string) =>
        sync({ name: "seven-seas", updateProgress: async () => {} }, [
          {
            ...recovered,
            id: "seven-seas",
            async getCalendar() {
              return {
                ...parseSevenSeasListing("<table>" + rows + "</table>"),
                fetchedAt: observed,
                sourceUrl: listingUrl,
                warnings: [],
              };
            },
          },
        ]);
      await t.test(
        "either order of complementary listing rows yields the same ISBN; inconsistent ISBNs require review",
        async () => {
          for (const reverse of [false, true]) {
            const key = "complementary-" + reverse;
            const path = "/books/" + key + "/";
            const rows = ["", "9780306406157"].map((isbn) =>
              row(key, "Complementary Vol. 1", "2028-01-01", isbn),
            );
            const run = (items: string[], at: string) =>
              runListing((reverse ? [...items].reverse() : items).join(""), at);
            assert.equal(
              await run(rows, "2027-01-01"),
              "1 edition releases checked",
            );
            const isbn = async () =>
              (
                await pool.query(
                  "SELECT isbn13 FROM releases WHERE source_id=$1",
                  [path],
                )
              ).rows;
            assert.deepEqual(await isbn(), [{ isbn13: "9780306406157" }]);
            assert.match(
              await run(
                [
                  ...rows.slice(1),
                  row(
                    key,
                    "Complementary Vol. 1",
                    "2028-01-01",
                    "9783161484100",
                  ),
                ],
                "2027-01-02",
              ),
              /Reconcile contradictory/,
            );
            assert.deepEqual(await isbn(), [{ isbn13: "9780306406157" }]);
            assert.equal(
              (
                await pool.query(
                  "SELECT 1 FROM publisher_listing_issues WHERE product_id=$1 AND issue='contradiction'",
                  [path],
                )
              ).rowCount,
              2,
            );
          }
        },
      );
      await t.test(
        "a VIZ delivery with competing series titles preserves the established name, evidence and follow in either order",
        async () => {
          // reverse: XML order of the competing products. olderClean: the clean listing was fetched before the
          // disputed one but arrives after it. curated: the work title was changed before the clean listing.
          for (const [reverse, olderClean, curated] of [
            [false, false, false],
            [true, false, false],
            [false, true, false],
            [false, false, true],
          ] as const) {
            const seriesKey = `title-conflict-${reverse}-${olderClean}-${curated}`;
            const book = (num: number, series: string) => `<Product>
              <RecordReference>${seriesKey}-${num}</RecordReference><NotificationType>03</NotificationType><ProductForm>BC</ProductForm>
              <Title><TitleType>01</TitleType><TitleText>Volume ${num}</TitleText></Title>
              <Series><SeriesIdentifier><SeriesIDType>01</SeriesIDType><IDValue>${seriesKey}</IDValue></SeriesIdentifier><TitleOfSeries>${series}</TitleOfSeries></Series>
              <Language><LanguageRole>01</LanguageRole><LanguageCode>eng</LanguageCode></Language>
              <Publisher><PublishingRole>01</PublishingRole><PublisherName>VIZ Media</PublisherName></Publisher>
              <CountryOfPublication>US</CountryOfPublication><BASICMainSubject>YAF010010</BASICMainSubject></Product>`;
            const deliver = (books: string[], at: string) =>
              sync({ name: "viz-onix", updateProgress: async () => {} }, [
                {
                  ...recovered,
                  id: "viz-onix",
                  async getCalendar() {
                    const xml =
                      '<ONIXMessage release="2.1">' +
                      (reverse ? [...books].reverse() : books).join("") +
                      "</ONIXMessage>";
                    return {
                      data: parseVizOnix(xml).data,
                      fetchedAt: at,
                      sourceUrl: "urn:fixture:titles:" + at,
                      warnings: [],
                    };
                  },
                },
              ]);
            const series = async () =>
              (
                await pool.query(
                  "SELECT id,title,work_id FROM publication_series WHERE source='viz-onix' AND source_id=$1",
                  [JSON.stringify(["01", "", seriesKey])],
                )
              ).rows[0];
            const workTitle = async (workId: string) =>
              (
                await pool.query("SELECT title FROM works WHERE id=$1", [
                  workId,
                ])
              ).rows[0].title;
            const competing = [book(1, "Eastern"), book(2, "Western")];
            assert.match(
              await deliver(
                competing,
                olderClean ? "2027-01-02" : "2027-01-01",
              ),
              /Reconcile conflicting viz-onix series titles/,
            );
            const pending = await series();
            assert.equal(pending.title, "Series title pending");
            assert.equal(
              await workTitle(pending.work_id),
              "Series title pending",
            );
            if (curated)
              await pool.query("UPDATE works SET title=$2 WHERE id=$1", [
                pending.work_id,
                "Curated title",
              ]);
            await deliver(
              [book(1, "Established")],
              olderClean ? "2027-01-01" : "2027-01-02",
            );
            const established = await series();
            assert.equal(established.title, "Established");
            assert.equal(established.id, pending.id);
            assert.equal(established.work_id, pending.work_id);
            const expectedWork = curated ? "Curated title" : "Established";
            assert.equal(await workTitle(established.work_id), expectedWork);
            await pool.query("INSERT INTO follows(series_id) VALUES ($1)", [
              established.id,
            ]);
            for (let replay = 0; replay < 2; replay++)
              assert.match(
                await deliver(competing, "2027-01-03"),
                /Reconcile conflicting viz-onix series titles/,
              );
            assert.deepEqual(await series(), established);
            assert.equal(await workTitle(established.work_id), expectedWork);
            assert.equal(
              (
                await pool.query("SELECT 1 FROM follows WHERE series_id=$1", [
                  established.id,
                ])
              ).rowCount,
              1,
            );
            assert.equal(
              (
                await pool.query(
                  "SELECT 1 FROM work_aliases WHERE work_id=$1",
                  [established.work_id],
                )
              ).rowCount,
              0,
            );
            const claims = await pool.query(
              `SELECT c.value FROM metadata_claims c JOIN releases r ON r.id=c.release_id
               JOIN editions e ON e.id=r.edition_id WHERE e.series_id=$1 AND c.field='series' AND c.source_url=$2 ORDER BY c.value`,
              [established.id, "urn:fixture:titles:2027-01-03"],
            );
            assert.deepEqual(claims.rows, [
              { value: "Eastern" },
              { value: "Western" },
            ]);
          }
        },
      );
      await t.test(
        "contradictory rows retain their evidence and preserve the last unambiguous release on replay",
        async () => {
          const product = "snapshot-vol-1";
          const prior = row(product, "Snapshot Vol. 1", "2028-01-01");
          const conflict =
            row(product, "Snapshot Vol. 1", "2028-12-01") +
            row(product, "Snapshot Vol. 1", "2028-12-08");
          await runListing(prior, "2027-01-01");
          for (let replay = 0; replay < 2; replay++) {
            const result = await runListing(conflict, "2027-01-02");
            assert.match(
              result,
              /Reconcile contradictory seven-seas listing for \/books\/snapshot-vol-1\//,
            );
            const { rows } = await pool.query(`SELECT release_date,
            (SELECT count(*)::int FROM release_date_changes WHERE release_id=r.id) changes,
            (SELECT array_agg(value #>> '{}' ORDER BY value) FROM metadata_claims WHERE release_id=r.id AND field='date') dates
            FROM catalog_releases r WHERE source='seven-seas' AND source_id='/books/snapshot-vol-1/'`);
            assert.deepEqual(rows, [
              {
                release_date: "2028-01-01",
                changes: 0,
                dates: ["2028-01-01", "2028-12-01", "2028-12-08"],
              },
            ]);
          }
          // A contradiction on first discovery has no authoritative date or canonical row.
          await runListing(
            conflict.replaceAll(product, "new-vol-1"),
            "2027-01-02",
          );
          assert.equal(
            (
              await pool.query(
                "SELECT 1 FROM releases WHERE source_id='/books/new-vol-1/'",
              )
            ).rowCount,
            0,
          );
          assert.equal(
            (
              await pool.query(
                "SELECT 1 FROM publisher_listing_issues WHERE product_id='/books/new-vol-1/'",
              )
            ).rowCount,
            2,
          );
        },
      );
      await t.test(
        "explicit Seven Seas exclusions hide matching editions, retain ownership and respect observation time",
        async () => {
          const key = "classified-vol-1";
          const eligible = row(key, "Classified Vol. 1", "2028-12-01");
          const unrelated = row(
            "unrelated-vol-1",
            "Other Vol. 1",
            "2028-12-02",
          );
          const excluded = row(
            key,
            "Classified (Light Novel) Vol. 1",
            "2028-12-01",
          );
          const path = "/books/classified-vol-1/";
          await runListing(eligible + unrelated, "2027-01-01");
          await pool.query(
            "INSERT INTO manual_tracking(release_id,status) SELECT id,'owned' FROM releases WHERE source_id=$1",
            [path],
          );
          const visible = async () =>
            (
              await pool.query(
                "SELECT source_id FROM catalog_releases WHERE source_id IN ($1,'/books/unrelated-vol-1/') ORDER BY source_id",
                [path],
              )
            ).rows.map((r) => r.source_id);
          assert.match(
            await runListing(eligible + excluded, "2027-01-02"),
            /Reconcile contradictory/,
          );
          assert.deepEqual(await visible(), [path, "/books/unrelated-vol-1/"]);
          assert.ok(
            !(
              await pool.query("SELECT * FROM catalog_releases LIMIT 0")
            ).fields.some((field) => field.name === "classification_seen"),
          );
          await runListing(excluded + unrelated, "2027-01-03");
          await runListing(eligible, "2027-01-02");
          assert.deepEqual(await visible(), ["/books/unrelated-vol-1/"]);
          assert.deepEqual(
            (
              await pool.query(
                `SELECT m.status,c.value,c.fetched_at::date AS observed FROM releases r JOIN manual_tracking m ON m.release_id=r.id
          JOIN metadata_claims c ON c.release_id=r.id WHERE r.source_id=$1 AND c.field='classification' AND c.source_url=$2 ORDER BY c.fetched_at`,
                [path, listingUrl],
              )
            ).rows,
            [
              { status: "owned", value: "Light Novel", observed: "2027-01-02" },
              { status: "owned", value: "Light Novel", observed: "2027-01-03" },
            ],
          );
          await runListing(eligible, "2027-01-04");
          await runListing(excluded, "2027-01-03");
          assert.deepEqual(await visible(), [path, "/books/unrelated-vol-1/"]);
        },
      );
      await t.test(
        "the daily publisher schedule carries the same tick through a delay and manual jobs omit it",
        async () => {
          const scheduled = await queue.upsertJobScheduler(
            "daily-" + daily.id,
            { every: 86400000 },
            { name: daily.id },
          );
          await scheduled.waitUntilFinished(events, 10000);
          assert.equal(scheduledTicks.length, 2);
          assert.ok(Number.isFinite(scheduledTicks[0]));
          assert.equal(scheduledTicks[0], scheduledTicks[1]);
          const manual = await queue.add(daily.id, {});
          await manual.waitUntilFinished(events, 10000);
          assert.equal(scheduledTicks.length, 3);
          assert.equal(scheduledTicks[2], undefined);
        },
      );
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
