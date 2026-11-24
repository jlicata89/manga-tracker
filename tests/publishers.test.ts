import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSevenSeas,
  parseSevenSeasListing,
  parseKodansha,
} from "../packages/providers/publishers";
test("Seven Seas indexes two manga volumes and excludes other formats", () => {
  const row = (i: number, category: string) =>
    '<tr><td>2026-12-01</td><td><a href="/books/synthetic-vol-' +
    i +
    '/">Synthetic Vol. ' +
    i +
    "</a></td><td>" +
    category +
    "</td><td></td></tr>";
  const rows = parseSevenSeas(
    "<table>" +
      row(1, "Manga") +
      row(2, "Manga") +
      row(3, "Novel") +
      "</table>",
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].seriesId, rows[1].seriesId);
  assert.notEqual(rows[0].productId, rows[1].productId);
  assert.equal(rows[0].isbn, null);
  assert.equal(rows[0].format, "print");
});
test("Seven Seas groups numbered ebooks without losing their product identities or display titles", () => {
  const books = parseSevenSeas(`<table>
    <tr><td>2026-12-01</td><td><a href="/books/synthetic-vol-1/">Synthetic Vol. 1 [Ebook]</a></td><td>Manga</td><td>4006381333931</td></tr>
    <tr><td>2026-12-02</td><td><a href="/books/synthetic-vol-2-ebook/">Synthetic Vol. 2 [EBook]</a></td><td>Manga</td><td>979-8217000166</td></tr>
  </table>`);
  assert.deepEqual(
    books.map(
      ({ seriesId, series, number, format, title, productId, isbn }) => ({
        seriesId,
        series,
        number,
        format,
        title,
        productId,
        isbn,
      }),
    ),
    [
      {
        seriesId: "/books/synthetic/",
        series: "Synthetic",
        number: "1",
        format: "digital",
        title: "Synthetic Vol. 1 [Ebook]",
        productId: "/books/synthetic-vol-1/",
        isbn: null,
      },
      {
        seriesId: "/books/synthetic/",
        series: "Synthetic",
        number: "2",
        format: "digital",
        title: "Synthetic Vol. 2 [EBook]",
        productId: "/books/synthetic-vol-2-ebook/",
        isbn: "9798217000166",
      },
    ],
  );
});
test("Kodansha keeps digital and print identity, release status and dates", () => {
  const volume = (n: number) =>
    "<article><h3>Synthetic Volume " +
    n +
    '</h3><a class="release-calendar__item-link" href="/series/synthetic/volume-' +
    n +
    '/"></a><span class="release-calendar__item-badge">Digital</span><span class="release-calendar__item-badge">Print</span></article>';
  const rows = parseKodansha(
    '<section class="release-calendar__week"><h2>Published on Nov. 3, 2026</h2>' +
      volume(1) +
      volume(2) +
      "</section>",
  );
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map((r) => r.format),
    ["digital", "print", "digital", "print"],
  );
  assert.equal(rows[0].date, "2026-11-03");
  assert.equal(rows[0].status, "released");
});
test("markup changes fail visibly", () => {
  for (const parse of [parseSevenSeas, parseKodansha])
    assert.throws(() => parse("<html/>"), /No recognized/);
});
test("the print archive distinguishes published volumes and excludes contradictory novel labels", () => {
  const row = (title: string) =>
    '<tr><td>2025-04-01</td><td><a href="/books/example/">' +
    title +
    "</a></td><td>Manga</td><td></td></tr>";
  const books = parseSevenSeas(
    "<table>" +
      row("Example Manga Vol. 2") +
      row("Another (Light Novel) Vol. 1 [Ebook]") +
      "</table>",
    true,
  );
  assert.equal(books.length, 1);
  assert.equal(books[0].status, "released");
});
test("an explicit publisher classification is retained even in an exclusion-only listing", () => {
  const listing = parseSevenSeasListing(`<table>
    <tr><td>2026-12-01</td><td><a href="/books/example/">Example Vol. 1 [Ebook]</a></td><td>Novel</td><td></td></tr>
  </table>`);
  assert.deepEqual(listing, {
    data: [],
    exclusions: [
      {
        productId: "/books/example/",
        title: "Example Vol. 1 [Ebook]",
        format: "digital",
        classification: "Novel",
      },
    ],
  });
});
