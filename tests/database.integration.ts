import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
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
