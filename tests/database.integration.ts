import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { ReleaseCandidate } from "../packages/providers";
test("migrations, concurrent synchronization, edition separation, claims and manual ownership", async () => {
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
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
