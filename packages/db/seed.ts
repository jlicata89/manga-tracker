import { ingest } from "./catalog";
import { recordListingIssue } from "./snapshot";
import { pool } from "./index";
import type { ReleaseCandidate } from "../providers";
const sample: ReleaseCandidate = {
  seriesId: "sample-work",
  productId: "sample-volume",
  series: "Example series",
  publisher: "Fixture publisher",
  title: "Example series Vol. 1",
  language: "en",
  market: "US",
  format: "print",
  edition: "Single",
  number: "1",
  isbn: null,
  date: "2026-11-24",
  precision: "day",
  dateKind: "on-sale",
  status: "scheduled",
  sourceUrl: null,
  coverUrl: null,
  description: null,
};
try {
  const observed = new Date().toISOString();
  await ingest("fixture", "1", sample, observed);
  await ingest(
    "fixture",
    "1",
    {
      ...sample,
      productId: "sample-cancelled",
      title: "Example series Vol. 0 (cancelled)",
      number: "0",
      date: "2026-11-01",
      status: "cancelled",
    },
    observed,
  );
  // An owned edition that a later publisher classification excludes from the calendar. Existing tracking of it
  // is kept on a second seed.
  const excluded = {
    ...sample,
    productId: "sample-art-book",
    title: "Example series Art Book",
    number: null,
    date: "2026-12-08",
  };
  const excludedId = await ingest("fixture", "1", excluded, observed);
  if (typeof excludedId === "string")
    await pool.query(
      "INSERT INTO manual_tracking(release_id,status) VALUES($1,'owned') ON CONFLICT (release_id) DO NOTHING",
      [excludedId],
    );
  await recordListingIssue(
    "fixture",
    "1",
    [
      {
        productId: excluded.productId,
        format: excluded.format,
        title: excluded.title,
        classification: "art book",
      },
    ],
    new Date(Date.parse(observed) + 1000).toISOString(),
    "https://example.org/fixture-classification",
    "exclusion",
  );
  console.log(
    "Seeded scheduled, cancelled and owned-but-excluded development releases",
  );
} finally {
  await pool.end();
}
