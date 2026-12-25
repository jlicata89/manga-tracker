import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import type { ReleaseCandidate } from "../packages/providers";
test("migrations, concurrent synchronization, edition separation, claims and manual ownership", async (t) => {
  const url = new URL(process.env.DATABASE_URL!);
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = "verify_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  url.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = url.href;
  const { pool } = await import("../packages/db/index");
  try {
    for (let i = 0; i < 2; i++)
      execFileSync(process.execPath, [
        "--import",
        "tsx",
        "packages/db/migrate.ts",
      ]);
    await t.test(
      "migration 017 supports repeated and missing ISBNs without enforcing uniqueness",
      async () => {
        const { rows } =
          await pool.query(`SELECT indisvalid, indisunique, pg_get_expr(indpred,indrelid) predicate
        FROM pg_index WHERE indexrelid = 'releases_isbn13'::regclass`);
        assert.deepEqual(rows, [
          {
            indisvalid: true,
            indisunique: false,
            predicate: "(isbn13 IS NOT NULL)",
          },
        ]);
      },
    );
    const { ingest } = await import("../packages/db/catalog");
    const r: ReleaseCandidate = {
      seriesId: "x",
      productId: "p",
      series: "Example",
      title: "Example 1",
      publisher: "Example House",
      language: "en",
      market: "US",
      edition: "standard",
      format: "print",
      date: "2026-11-20",
      precision: "day",
      dateKind: "on-sale",
      number: "1",
      isbn: null,
      sourceUrl: "https://example.org/book",
      coverUrl: null,
      description: null,
      status: "scheduled",
    };
    const ids = await Promise.all(
      [1, 2].map(() => ingest("test", "1", r, "2026-10-01T00:00:00Z")),
    );
    assert.equal(ids[0], ids[1]);
    await pool.query("INSERT INTO manual_tracking VALUES($1,'owned')", [
      ids[0],
    ]);
    const digital = await ingest(
      "test",
      "1",
      { ...r, format: "digital" },
      "2026-10-01T00:00:00Z",
    );
    assert.notEqual(digital, ids[0]);
    await ingest(
      "test",
      "1",
      { ...r, date: "2026-12-01" },
      "2026-10-02T00:00:00Z",
    );
    await ingest(
      "test",
      "1",
      { ...r, date: null, precision: null },
      "2026-10-03T00:00:00Z",
    );
    assert.deepEqual(
      (
        await pool.query(
          "SELECT release_date FROM releases JOIN manual_tracking ON release_id=id WHERE id=$1",
          [ids[0]],
        )
      ).rows.map((row) => row.release_date),
      ["2026-12-01"],
    );
    assert.equal(
      (await pool.query("SELECT status FROM manual_tracking")).rows[0].status,
      "owned",
    );
    assert.equal(
      (await pool.query("SELECT previous_date FROM release_date_changes"))
        .rows[0].previous_date,
      "2026-11-20",
    );
    assert.equal(
      (
        await pool.query(
          "SELECT * FROM metadata_claims WHERE release_id=$1 AND field='date'",
          [ids[0]],
        )
      ).rowCount,
      2,
    );
    await assert.rejects(
      pool.query("INSERT INTO manual_tracking VALUES($1,'made-up')", [digital]),
    );
    await t.test(
      "older snapshots retain their dated evidence and identity conflicts exactly once",
      async () => {
        const current = {
          ...r,
          productId: "archive-product",
          title: "Current title",
        };
        const latest = "2026-10-02T00:00:00Z",
          earlier = "2026-10-01T00:00:00Z";
        const recentUrl = "https://example.org/current",
          archiveUrl = "https://example.org/archive";
        const id = await ingest("test", "1", current, latest, recentUrl);
        await pool.query("INSERT INTO manual_tracking VALUES($1,'owned')", [
          id,
        ]);
        const old = { ...current, title: "Earlier title", date: "2026-09-15" };
        for (let i = 0; i < 2; i++) {
          await ingest("test", "1", old, earlier, archiveUrl);
          await ingest(
            "test",
            "1",
            { ...old, number: "7" },
            earlier,
            archiveUrl,
          );
        }
        assert.deepEqual(
          (
            await pool.query(
              "SELECT value,source_url,fetched_at=$2 AS earlier FROM metadata_claims WHERE release_id=$1 AND field='title' ORDER BY fetched_at",
              [id, earlier],
            )
          ).rows,
          [
            { value: old.title, source_url: archiveUrl, earlier: true },
            { value: current.title, source_url: recentUrl, earlier: false },
          ],
        );
        assert.deepEqual(
          (
            await pool.query(
              "SELECT field,source_url,observed_at=$2 AS earlier FROM release_identity_conflicts WHERE release_id=$1",
              [id, earlier],
            )
          ).rows,
          [{ field: "number", source_url: archiveUrl, earlier: true }],
        );
        assert.deepEqual(
          (
            await pool.query(
              "SELECT title, release_date, last_seen=$2 AS latest,m.status AS tracking FROM releases r JOIN manual_tracking m ON m.release_id=r.id WHERE r.id=$1",
              [id, latest],
            )
          ).rows,
          [
            {
              title: current.title,
              release_date: current.date,
              latest: true,
              tracking: "owned",
            },
          ],
        );
      },
    );
    await t.test(
      "reaffirmations survive late evidence and exact replays",
      async () => {
        const product = { ...r, productId: "reaffirmed" };
        const first = "2026-10-01",
          late = "2026-10-02",
          last = "2026-10-03";
        const id = await ingest("test", "1", product, first);
        for (let i = 0; i < 2; i++) {
          await ingest("test", "1", product, last);
          await ingest("test", "1", { ...product, title: "Other title" }, late);
          await ingest("test", "2", product, last);
        }
        assert.deepEqual(
          (
            await pool.query(
              "SELECT fetched_at::date AS day, value, parser_version FROM metadata_claims WHERE release_id=$1 AND field='title' ORDER BY fetched_at,parser_version",
              [id],
            )
          ).rows,
          [
            { day: first, value: r.title, parser_version: "1" },
            { day: late, value: "Other title", parser_version: "1" },
            { day: last, value: r.title, parser_version: "1" },
            { day: last, value: r.title, parser_version: "2" },
          ],
        );
        assert.equal(
          (await pool.query("SELECT title FROM releases WHERE id=$1", [id]))
            .rows[0].title,
          r.title,
        );
      },
    );
    await t.test(
      "a clean classification newer than an exclusion survives a later identity conflict in either arrival order",
      async () => {
        const { recordListingIssue } = await import("../packages/db/snapshot");
        for (const conflictFirst of [false, true]) {
          const product = {
            ...r,
            productId: "classification-" + conflictFirst,
            isbn: "9780306406157",
          };
          const id = await ingest("seven-seas", "1", product, "2026-10-01");
          await recordListingIssue(
            "seven-seas",
            "1",
            [
              {
                productId: product.productId,
                format: product.format,
                title: product.title,
                classification: "Light Novel",
              },
            ],
            "2026-10-02",
            product.sourceUrl!,
            "exclusion",
          );
          const clean = () => ingest("seven-seas", "1", product, "2026-10-03");
          const conflict = () =>
            ingest(
              "seven-seas",
              "1",
              { ...product, isbn: "9783161484100" },
              "2026-10-04",
            );
          if (conflictFirst) {
            await conflict();
            await clean();
          } else {
            await clean();
            await conflict();
          }
          assert.deepEqual(
            (
              await pool.query(
                "SELECT isbn13,last_seen::date AS latest,classification_seen::date AS classified FROM releases WHERE id=$1 AND id IN (SELECT id FROM catalog_releases)",
                [id],
              )
            ).rows,
            [
              {
                isbn13: product.isbn,
                latest: "2026-10-04",
                classified: "2026-10-03",
              },
            ],
          );
        }
      },
    );
    await t.test(
      "classification upgrade distinguishes rejected observations from legacy accepted classifications",
      async () => {
        const db = await pool.connect();
        try {
          await db.query("BEGIN");
          const legacy = schema + "_upgrade";
          await db.query("CREATE SCHEMA " + legacy);
          await db.query("SET LOCAL search_path=" + legacy);
          const dir = new URL("../packages/db/migrations/", import.meta.url);
          const migrate = async (name: string) =>
            db.query(await readFile(new URL(name, dir), "utf8"));
          for (const name of (await readdir(dir))
            .filter((n) => n.endsWith(".sql") && n < "012")
            .sort())
            await migrate(name);
          await db.query(`
          WITH work AS (INSERT INTO works(title) VALUES ('Legacy') RETURNING id),
          publisher AS (INSERT INTO publishers(name) VALUES('Seven Seas') RETURNING id),
          series AS (INSERT INTO publication_series(work_id,publisher_id,title,language,market,source,source_id)
            SELECT work.id,publisher.id,'Legacy','en','US','seven-seas','legacy' FROM work,publisher RETURNING id),
          edition AS (INSERT INTO editions(series_id,format,label) SELECT id,'print','standard' FROM series RETURNING id)
          INSERT INTO releases(edition_id,source,source_id,title,date_kind,status,number_label,last_seen)
            SELECT id,'seven-seas',key,key,'publication','scheduled','1','2026-10-03' FROM edition,unnest(ARRAY['conflict','control']) key;
          INSERT INTO metadata_claims(release_id,field,value,source,source_url,fetched_at,parser_version)
            SELECT id,'number','"1"','seven-seas','https://example.org/list','2026-10-01','1' FROM releases;
          INSERT INTO metadata_claims(release_id,field,value,source,source_url,fetched_at,parser_version)
            SELECT id,'number','"2"','seven-seas','https://example.org/list','2026-10-03','1' FROM releases WHERE source_id='conflict';
          INSERT INTO release_identity_conflicts(release_id,field,canonical_value,observed_value,source_url,observed_at)
            SELECT id,'number','1','2','https://example.org/list','2026-10-03' FROM releases WHERE source_id='conflict';
        `);
          await migrate("012_listing_issues.sql");
          await migrate("013_classification_evidence.sql");
          await db.query(`INSERT INTO publisher_listing_issues(source,product_id,format,issue,source_url,parser_version,observation,observation_hash,first_seen,last_seen)
          SELECT source,source_id,'print','exclusion','https://example.org/archive','1','{}',sha256('evidence'),'2026-10-02','2026-10-02' FROM releases`);
          assert.deepEqual(
            (await db.query("SELECT source_id FROM catalog_releases")).rows,
            [{ source_id: "control" }],
          );
          assert.equal(
            (await db.query("SELECT count(*)::int AS count FROM releases"))
              .rows[0].count,
            2,
          );
        } finally {
          await db.query("ROLLBACK");
          db.release();
        }
      },
    );
    await t.test(
      "work title upgrade resolves only unambiguous placeholder works and is idempotent",
      async () => {
        const db = await pool.connect();
        try {
          await db.query("BEGIN");
          const legacy = schema + "_titles";
          await db.query("CREATE SCHEMA " + legacy);
          await db.query("SET LOCAL search_path=" + legacy);
          const dir = new URL("../packages/db/migrations/", import.meta.url);
          const migrate = async (name: string) =>
            db.query(await readFile(new URL(name, dir), "utf8"));
          for (const name of (await readdir(dir))
            .filter((n) => n.endsWith(".sql") && n < "014")
            .sort())
            await migrate(name);
          await db.query(`
          INSERT INTO publishers(name) VALUES('VIZ Media');
          INSERT INTO works(id,title) VALUES
            ('00000000-0000-4000-8000-000000000001','Series title pending'),
            ('00000000-0000-4000-8000-000000000002','Series title pending'),
            ('00000000-0000-4000-8000-000000000003','Curated'),
            ('00000000-0000-4000-8000-000000000004','Series title pending');
          INSERT INTO publication_series(work_id,publisher_id,title,language,market,source,source_id,title_observed_at)
          SELECT ('00000000-0000-4000-8000-00000000000' || v.n)::uuid,p.id,v.title,'en','US','viz-onix',v.key,v.observed::timestamptz
          FROM publishers p,(VALUES
            (1,'resolved','Resolved','2027-01-02'),
            (2,'unresolved','Series title pending',NULL),
            (3,'curated','Other','2027-01-02'),
            (4,'split-a','North','2027-01-02'),
            (4,'split-b','South','2027-01-02')
          ) v(n,key,title,observed);
        `);
          const titles = async () =>
            (
              await db.query(
                "SELECT s.source_id,w.title FROM works w JOIN publication_series s ON s.work_id=w.id ORDER BY s.source_id",
              )
            ).rows;
          await migrate("014_resolved_work_titles.sql");
          const expected = [
            { source_id: "curated", title: "Curated" },
            { source_id: "resolved", title: "Resolved" },
            { source_id: "split-a", title: "Series title pending" },
            { source_id: "split-b", title: "Series title pending" },
            { source_id: "unresolved", title: "Series title pending" },
          ];
          assert.deepEqual(await titles(), expected);
          await migrate("014_resolved_work_titles.sql");
          assert.deepEqual(await titles(), expected);
          assert.equal(
            (await db.query("SELECT count(*)::int AS count FROM work_aliases"))
              .rows[0].count,
            0,
          );
        } finally {
          await db.query("ROLLBACK");
          db.release();
        }
      },
    );
    for (const [code, status] of [
      ["03", "delayed"],
      ["01", "cancelled"],
    ])
      await t.test(
        "VIZ status " +
          code +
          " clears the previous date, retains tracking and replays once",
        async () => {
          const { parseVizOnix } =
            await import("../packages/providers/additional/viz-onix");
          const delivery = (status: string, date: string) =>
            parseVizOnix(`<ONIXMessage release="2.1"><Product>
        <RecordReference>withdrawn-${code}</RecordReference><NotificationType>03</NotificationType><ProductForm>BC</ProductForm>
        <Title><TitleType>01</TitleType><TitleText>Postponed volume</TitleText></Title>
        <Language><LanguageRole>01</LanguageRole><LanguageCode>eng</LanguageCode></Language>
        <Publisher><PublishingRole>01</PublishingRole><PublisherName>VIZ Media LLC</PublisherName></Publisher>
        <CountryOfPublication>US</CountryOfPublication><BASICMainSubject>YAF010010</BASICMainSubject>
        <PublishingStatus>${status}</PublishingStatus>${date}
        </Product></ONIXMessage>`).data[0];
          const id = await ingest(
            "viz-onix",
            "1",
            delivery("02", "<PublicationDate>20270309</PublicationDate>"),
            "2026-10-01T00:00:00Z",
          );
          await pool.query("INSERT INTO manual_tracking VALUES($1,'owned')", [
            id,
          ]);
          const withheld = delivery(code, "");
          for (let i = 0; i < 2; i++)
            await ingest("viz-onix", "1", withheld, "2026-10-02T00:00:00Z");
          assert.deepEqual(
            (
              await pool.query(
                "SELECT r.status,release_date,precision,m.status AS tracking FROM releases r JOIN manual_tracking m ON m.release_id=r.id WHERE r.id=$1",
                [id],
              )
            ).rows,
            [
              {
                status,
                release_date: null,
                precision: null,
                tracking: "owned",
              },
            ],
          );
          assert.deepEqual(
            (
              await pool.query(
                "SELECT previous_date,new_date,previous_precision,new_precision FROM release_date_changes WHERE release_id=$1",
                [id],
              )
            ).rows,
            [
              {
                previous_date: "2027-03-09",
                new_date: null,
                previous_precision: "day",
                new_precision: null,
              },
            ],
          );
        },
      );
    await t.test(
      "identity conflicts advance last_seen and block stale canonical updates",
      async (t) => {
        const base = { ...r, productId: "conflict-watermark" };
        const first = "2026-10-01T00:00:00.000001Z";
        const stale = "2026-10-01T00:00:00.000002Z";
        const latest = "2026-10-01T00:00:00.000003Z";
        const id = await ingest("test", "1", base, first);
        await pool.query("INSERT INTO manual_tracking VALUES($1,'owned')", [
          id,
        ]);
        await ingest("test", "1", { ...base, number: "2" }, latest);
        await ingest(
          "test",
          "1",
          { ...base, date: "2029-01-01", status: "cancelled" },
          stale,
        );
        const releaseState = async (expectedTime: string) =>
          (
            await pool.query(
              `SELECT r.last_seen=$2 AS latest, r.number_label, r.release_date, r.status, m.status AS tracking
             FROM releases r JOIN manual_tracking m ON m.release_id=r.id WHERE r.id=$1`,
              [id, expectedTime],
            )
          ).rows;
        const expected = [
          {
            latest: true,
            number_label: "1",
            release_date: base.date,
            status: base.status,
            tracking: "owned",
          },
        ];
        assert.deepEqual(await releaseState(latest), expected);
        assert.deepEqual(
          (
            await pool.query(
              `SELECT observed_value FROM release_identity_conflicts
             WHERE release_id=$1 AND field='number' AND observed_at=$2`,
              [id, latest],
            )
          ).rows,
          [{ observed_value: "2" }],
        );
        await t.test(
          "009 backfills older last_seen values and preserves newer checks",
          async () => {
            const backfill = await readFile(
              new URL(
                "../packages/db/migrations/009_conflict_last_seen.sql",
                import.meta.url,
              ),
              "utf8",
            );
            // Recreate the pre-upgrade state with a recorded conflict newer than the release.
            await pool.query("UPDATE releases SET last_seen=$2 WHERE id=$1", [
              id,
              first,
            ]);
            assert.equal((await pool.query(backfill)).rowCount, 1);
            assert.deepEqual(await releaseState(latest), expected);
            const laterCheck = "2026-10-02T00:00:00Z";
            await ingest("test", "1", base, laterCheck);
            assert.equal((await pool.query(backfill)).rowCount, 0);
            assert.deepEqual(await releaseState(laterCheck), expected);
          },
        );
      },
    );
    await t.test(
      "an undated publication supersedes a dated preorder without borrowing its date",
      async () => {
        const base = { ...r, productId: "promote-dated-preorder" };
        const preorder = {
          ...base,
          dateKind: "preorder",
          status: "announced",
        } as const;
        const id = await ingest("test", "1", preorder, "2026-10-01T00:00:00Z");
        await ingest(
          "test",
          "1",
          {
            ...base,
            dateKind: "publication",
            status: "released",
            date: null,
            precision: null,
          },
          "2026-10-02T00:00:00Z",
        );
        await ingest("test", "1", preorder, "2026-10-03T00:00:00Z");
        assert.deepEqual(
          (
            await pool.query(
              "SELECT date_kind,status,release_date,precision,publication_event(date_kind,status) AS publication FROM releases WHERE id=$1",
              [id],
            )
          ).rows,
          [
            {
              date_kind: "publication",
              status: "released",
              release_date: null,
              precision: null,
              publication: true,
            },
          ],
        );
        assert.deepEqual(
          (
            await pool.query(
              "SELECT field,value FROM metadata_claims WHERE release_id=$1 AND fetched_at=$2 AND field IN ('date','dateKind') ORDER BY field",
              [id, "2026-10-01T00:00:00Z"],
            )
          ).rows,
          [
            { field: "date", value: base.date },
            { field: "dateKind", value: "preorder" },
          ],
        );
      },
    );
    await t.test(
      "edition changes preserve the tracked product and its evidence",
      async () => {
        const revised = { ...r, edition: "Deluxe edition" };
        const observed = "2026-10-04T00:00:00Z";
        const id = await ingest("test", "2", revised, observed);
        assert.equal(id, ids[0]);
        assert.deepEqual(
          (
            await pool.query(
              `SELECT e.label,m.status FROM releases b JOIN editions e ON e.id=b.edition_id
           JOIN manual_tracking m ON m.release_id=b.id WHERE b.id=$1`,
              [id],
            )
          ).rows,
          [{ label: r.edition, status: "owned" }],
        );
        assert.deepEqual(
          (
            await pool.query(
              `SELECT c.canonical_value,c.observed_value,m.value FROM release_identity_conflicts c
           JOIN metadata_claims m ON m.release_id=c.release_id AND m.field=c.field AND m.fetched_at=c.observed_at
           WHERE c.release_id=$1 AND c.field='edition'`,
              [id],
            )
          ).rows,
          [
            {
              canonical_value: r.edition,
              observed_value: revised.edition,
              value: revised.edition,
            },
          ],
        );
        assert.equal(
          (
            await pool.query(
              "SELECT 1 FROM release_date_changes WHERE release_id=$1",
              [id],
            )
          ).rowCount,
          1,
        );
        assert.notEqual(
          await ingest("other-source", "2", revised, observed),
          id,
        );
        assert.equal(
          await ingest(
            "test",
            "2",
            { ...revised, format: "digital" },
            observed,
          ),
          digital,
        );
      },
    );
    await t.test(
      "concurrent observations with different series keys preserve one product per format",
      async () => {
        const productId = "concurrent-product";
        const timestamp = "2026-10-04T00:00:00Z";
        const captured = await Promise.all(
          ["collection-a", "collection-b"].map((seriesId) =>
            ingest("test", "2", { ...r, productId, seriesId }, timestamp),
          ),
        );
        assert.equal(captured[0], captured[1]);
        assert.equal(
          (
            await pool.query(
              "SELECT id FROM releases WHERE source='test' AND source_id=$1",
              [productId],
            )
          ).rowCount,
          1,
        );
        assert.equal(
          (
            await pool.query(
              "SELECT 1 FROM release_identity_conflicts WHERE release_id=$1 AND field='seriesId' AND canonical_value<>observed_value",
              [captured[0]],
            )
          ).rowCount,
          1,
        );
      },
    );
    await t.test(
      "a pre-existing duplicate product is left intact for reconciliation",
      async () => {
        const input = { ...r, productId: "already-ambiguous" };
        const id = await ingest("test", "1", input, "2026-10-01T00:00:00Z");
        // A previous release could use a second edition label for the same product.
        await pool.query(
          `WITH legacy_edition AS (
           INSERT INTO editions(series_id,format,label)
           SELECT e.series_id,e.format,'Legacy label' FROM editions e JOIN releases b ON b.edition_id=e.id WHERE b.id=$1
           RETURNING id
         )
         INSERT INTO releases(edition_id,source,source_id,title,date_kind,status)
         SELECT e.id,b.source,b.source_id,b.title,b.date_kind,b.status FROM legacy_edition e,releases b WHERE b.id=$1`,
          [id],
        );
        await assert.rejects(
          ingest(
            "test",
            "2",
            { ...input, title: "Changed" },
            "2099-10-02T00:00:00Z",
          ),
        );
        assert.deepEqual(
          (
            await pool.query(
              "SELECT title FROM releases WHERE source='test' AND source_id=$1",
              [input.productId],
            )
          ).rows,
          [{ title: r.title }, { title: r.title }],
        );
      },
    );
    await t.test(
      "an undated publication supersedes an undated announcement before a dated preorder arrives",
      async () => {
        const base = {
          ...r,
          productId: "promote-undated",
          date: null,
          precision: null,
        };
        const id = await ingest(
          "test",
          "1",
          { ...base, dateKind: "announcement", status: "announced" },
          "2026-10-01T00:00:00Z",
        );
        await ingest(
          "test",
          "1",
          { ...base, dateKind: "publication", status: "released" },
          "2026-10-02T00:00:00Z",
        );
        await ingest(
          "test",
          "1",
          {
            ...r,
            productId: base.productId,
            dateKind: "preorder",
            status: "announced",
          },
          "2026-10-03T00:00:00Z",
        );
        assert.deepEqual(
          (
            await pool.query(
              "SELECT date_kind,status,release_date,precision FROM releases WHERE id=$1",
              [id],
            )
          ).rows,
          [
            {
              date_kind: "publication",
              status: "released",
              release_date: null,
              precision: null,
            },
          ],
        );
        assert.deepEqual(
          (
            await pool.query(
              "SELECT value FROM metadata_claims WHERE release_id=$1 AND field='dateKind' ORDER BY fetched_at",
              [id],
            )
          ).rows.map((row) => row.value),
          ["announcement", "publication", "preorder"],
        );
      },
    );
    await t.test(
      "resyncing a legacy Seven Seas ebook retains its identity and reports the series for review",
      async () => {
        const { sync } = await import("../apps/worker/sync");
        const updated: ReleaseCandidate = {
          ...r,
          publisher: "Seven Seas",
          format: "digital",
          title: "Example Vol. 1 [Ebook]",
          seriesId: "/books/example/",
          productId: "/books/example-vol-1-ebook/",
        };
        const legacy = {
          ...updated,
          seriesId: updated.productId,
          series: updated.title,
          number: null,
        };
        const releaseId = await ingest(
          "seven-seas",
          "2",
          legacy,
          "2026-10-01T00:00:00Z",
        );
        const seriesId = (
          await pool.query(
            "INSERT INTO follows(series_id,preferred_format) SELECT id,'digital' FROM publication_series WHERE source=$1 AND source_id=$2 RETURNING series_id",
            ["seven-seas", legacy.seriesId],
          )
        ).rows[0].series_id;
        await pool.query("INSERT INTO manual_tracking VALUES($1,'owned')", [
          releaseId,
        ]);
        const next = {
          ...updated,
          title: "Example Vol. 2 [Ebook]",
          productId: "/books/example-vol-2-ebook/",
          number: "2",
        };
        const detail = await sync(
          { name: "seven-seas", updateProgress: async () => {} },
          [
            {
              id: "seven-seas",
              version: "3",
              capabilities: new Set(["getCalendar"]),
              async getCalendar() {
                return {
                  data: [updated, next],
                  fetchedAt: "2026-10-02T00:00:00Z",
                  sourceUrl: "https://example.org/calendar",
                  warnings: [],
                };
              },
            },
          ],
        );
        assert.ok(
          detail.includes(
            "Review legacy Seven Seas ebook series for " + legacy.productId,
          ),
        );
        assert.deepEqual(
          (
            await pool.query(
              `SELECT b.id,b.number_label,m.status,s.id AS series_id,f.preferred_format
         FROM releases b JOIN editions e ON e.id=b.edition_id JOIN publication_series s ON s.id=e.series_id
         LEFT JOIN follows f ON f.series_id=s.id LEFT JOIN manual_tracking m ON m.release_id=b.id
         WHERE b.source='seven-seas' AND b.source_id=$1`,
              [legacy.productId],
            )
          ).rows,
          [
            {
              id: releaseId,
              number_label: "1",
              status: "owned",
              series_id: seriesId,
              preferred_format: "digital",
            },
          ],
        );
        assert.deepEqual(
          (
            await pool.query(
              `SELECT s.source_id FROM releases b JOIN editions e ON e.id=b.edition_id JOIN publication_series s ON s.id=e.series_id
         WHERE b.source='seven-seas' AND b.source_id=$1`,
              [next.productId],
            )
          ).rows,
          [{ source_id: updated.seriesId }],
        );
        assert.equal(
          (
            await pool.query(
              "SELECT value FROM metadata_claims WHERE release_id=$1 AND field='seriesId' AND parser_version='3'",
              [releaseId],
            )
          ).rows[0].value,
          updated.seriesId,
        );
      },
    );
    await t.test(
      "a revised publication period replaces an excluded date and preserves overlapping precision",
      async () => {
        const observe = (
          date: string,
          precision: NonNullable<ReleaseCandidate["precision"]>,
          fetchedAt: string,
        ) =>
          ingest(
            "test",
            "1",
            { ...r, productId: "revised", date, precision },
            fetchedAt,
          );
        const id = await observe("2027-03-09", "day", "2026-10-01T00:00:00Z");
        await observe("2027-03-01", "month", "2026-10-02T00:00:00Z");
        await observe("2027-01-01", "year", "2026-10-03T00:00:00Z");
        await observe("2027-05-01", "month", "2026-10-04T00:00:00Z");
        await observe("2027-03-09", "day", "2026-10-01T00:00:00Z");
        assert.deepEqual(
          (
            await pool.query(
              "SELECT release_date,precision FROM releases WHERE id=$1",
              [id],
            )
          ).rows,
          [{ release_date: "2027-05-01", precision: "month" }],
        );
        await observe("2028-01-01", "year", "2026-10-05T00:00:00Z");
        assert.deepEqual(
          (
            await pool.query(
              "SELECT previous_date,new_date,previous_precision,new_precision FROM release_date_changes WHERE release_id=$1 ORDER BY observed_at",
              [id],
            )
          ).rows,
          [
            {
              previous_date: "2027-03-09",
              new_date: "2027-05-01",
              previous_precision: "day",
              new_precision: "month",
            },
            {
              previous_date: "2027-05-01",
              new_date: "2028-01-01",
              previous_precision: "month",
              new_precision: "year",
            },
          ],
        );
      },
    );
    await t.test(
      "a dated non-publication claim preserves an undated publication",
      async () => {
        const base = { ...r, productId: "undated" };
        const id = await ingest(
          "test",
          "1",
          { ...base, date: null, precision: null },
          "2026-10-01T00:00:00Z",
        );
        for (const [dateKind, fetchedAt] of [
          ["preorder", "2026-10-02T00:00:00Z"],
          ["announcement", "2026-10-03T00:00:00Z"],
        ] as const) {
          await ingest(
            "test",
            "1",
            { ...base, dateKind, status: "announced" },
            fetchedAt,
          );
          assert.deepEqual(
            (
              await pool.query(
                "SELECT release_date,precision,date_kind,status FROM releases WHERE id=$1",
                [id],
              )
            ).rows,
            [
              {
                release_date: null,
                precision: null,
                date_kind: "on-sale",
                status: "scheduled",
              },
            ],
          );
          assert.equal(
            (
              await pool.query(
                "SELECT value FROM metadata_claims WHERE release_id=$1 AND field='dateKind' AND fetched_at=$2",
                [id, fetchedAt],
              )
            ).rows[0].value,
            dateKind,
          );
        }
        assert.equal(
          (
            await pool.query(
              "SELECT value FROM metadata_claims WHERE release_id=$1 AND field='date'",
              [id],
            )
          ).rows[0].value,
          r.date,
        );
        await ingest("test", "1", base, "2026-10-04T00:00:00Z");
        assert.equal(
          (
            await pool.query("SELECT release_date FROM releases WHERE id=$1", [
              id,
            ])
          ).rows[0].release_date,
          r.date,
        );
      },
    );
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
