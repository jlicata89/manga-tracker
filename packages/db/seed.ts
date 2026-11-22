import { ingest } from "./catalog";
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
  await ingest("fixture", "1", sample, new Date().toISOString());
  console.log("Seeded synthetic development release");
} finally {
  await pool.end();
}
