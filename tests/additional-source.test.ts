import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createVizOnix,
  maxFeedBytes,
  parseVizOnix,
} from "../packages/providers/additional/viz-onix";
const book = (
  n: number,
) => `<Product><RecordReference>book-${n}</RecordReference><NotificationType>03</NotificationType><ProductForm>BC</ProductForm>
<ProductIdentifier><ProductIDType>15</ProductIDType><IDValue>${n === 1 ? "9780306406157" : "9783161484100"}</IDValue></ProductIdentifier>
<Title><TitleType>01</TitleType><TitleText>Example volume ${n}</TitleText></Title>
<Series><SeriesIdentifier><SeriesIDType>01</SeriesIDType><IDTypeName>publisher</IDTypeName><IDValue>S-01</IDValue></SeriesIdentifier><TitleOfSeries>Example</TitleOfSeries><NumberWithinSeries>${n}</NumberWithinSeries></Series>
<Language><LanguageRole>01</LanguageRole><LanguageCode>eng</LanguageCode></Language>
<Publisher><PublishingRole>01</PublishingRole><PublisherName>VIZ Media LLC</PublisherName></Publisher><CountryOfPublication>US</CountryOfPublication>
<BASICMainSubject>YAF010010</BASICMainSubject><PublishingStatus>02</PublishingStatus><PublicationDate>20270309</PublicationDate>
<ProductWebsite><ProductWebsiteLink>https://www.viz.com/example/product-${n}</ProductWebsiteLink></ProductWebsite></Product>`;
const feed = (...rows: string[]) =>
  `<ONIXMessage release="2.1">${rows.join("")}</ONIXMessage>`;

test("VIZ US print and digital volumes preserve distributor product identity, source and date precision", () => {
  const r = parseVizOnix(
    feed(
      book(1),
      book(2).replace(">BC<", ">DG<").replace("20270309", "202705"),
    ),
  );
  assert.equal(r.skipped, 0);
  assert.deepEqual(
    r.data.map((b) => [
      b.productId,
      b.number,
      b.format,
      b.date,
      b.precision,
      b.sourceUrl,
    ]),
    [
      [
        "book-1",
        "1",
        "print",
        "2027-03-09",
        "day",
        "https://www.viz.com/example/product-1",
      ],
      [
        "book-2",
        "2",
        "digital",
        "2027-05-01",
        "month",
        "https://www.viz.com/example/product-2",
      ],
    ],
  );
  assert.equal(r.data[0].seriesId, r.data[1].seriesId);
  assert.equal(r.data[1].status, "scheduled");
  assert.equal(r.data[1].dateKind, "publication");
});
test("VIZ feed excludes other publishers, countries, languages, and novel subjects", () => {
  const row = book(1);
  const result = parseVizOnix(
    feed(
      row.replace("VIZ Media LLC", "Example Press"),
      row.replace(">US<", ">JP<"),
      row.replace(">eng<", ">jpn<"),
      row.replace("YAF010010", "YAF035000"),
    ),
  );
  assert.equal(result.data.length, 0);
  assert.equal(result.skipped, 4);
});
test("VIZ imports full and split distinctive product and series titles in the same delivery", () => {
  const reference = book(2)
    .replace(
      "<TitleText>Example volume 2</TitleText>",
      "<TitlePrefix>The</TitlePrefix><TitleWithoutPrefix>Example volume 2</TitleWithoutPrefix>",
    )
    .replace(
      "<TitleOfSeries>Example</TitleOfSeries>",
      "<Title><TitleType>01</TitleType><TitlePrefix>The</TitlePrefix><TitleWithoutPrefix>Example</TitleWithoutPrefix></Title>",
    );
  const short = book(3)
    .replace(
      "<Title><TitleType>01</TitleType><TitleText>Example volume 3</TitleText></Title>",
      "<title><b202>01</b202><b030>An</b030><b031>Example volume 3</b031></title>",
    )
    .replace(
      "<TitleOfSeries>Example</TitleOfSeries>",
      "<title><b202>01</b202><b030>An</b030><b031>Example</b031></title>",
    );
  assert.deepEqual(
    parseVizOnix(feed(book(1), reference, short)).data.map((r) => [
      r.title,
      r.series,
    ]),
    [
      ["Example volume 1", "Example"],
      ["The Example volume 2", "The Example"],
      ["An Example volume 3", "An Example"],
    ],
  );
});
test("VIZ imports standalone distinctive titles alongside type-01 titles", () => {
  const replaceTitle = (n: number, tag: string) =>
    book(n).replace(/<Title>.*?<\/Title>/, `<${tag}>Standalone ${n}</${tag}>`);
  const { data, skipped } = parseVizOnix(
    feed(book(1), replaceTitle(2, "DistinctiveTitle"), replaceTitle(3, "b028")),
  );
  assert.equal(skipped, 0);
  assert.deepEqual(
    data.map((r) => [r.productId, r.title]),
    [
      ["book-1", "Example volume 1"],
      ["book-2", "Standalone 2"],
      ["book-3", "Standalone 3"],
    ],
  );
});
test("cancellation and indefinite postponement explicitly withdraw an omitted publication date", () => {
  const undated = book(1).replace(
    /<PublicationDate>.*?<\/PublicationDate>/,
    "",
  );
  const record = (xml: string) => parseVizOnix(feed(xml)).data[0];
  assert.equal(record(undated).dateWithdrawn, undefined);
  for (const code of ["01", "03"])
    assert.equal(
      record(
        undated.replace(
          "<PublishingStatus>02</PublishingStatus>",
          `<b394>${code}</b394>`,
        ),
      ).dateWithdrawn,
      true,
    );
});
test("VIZ subject classification reads ONIX 2.1 reference and short code tags", () => {
  const main = "<BASICMainSubject>YAF010010</BASICMainSubject>";
  const subjects = [
    "<b064>YAF010010</b064>",
    "<MainSubject><MainSubjectSchemeIdentifier>10</MainSubjectSchemeIdentifier><SubjectCode>YAF010010</SubjectCode></MainSubject>",
    "<mainsubject><b191>10</b191><b069>YAF010010</b069></mainsubject>",
    "<mainsubject><b191>10</b191><b192>YAF010010</b192></mainsubject>",
  ];
  const result = parseVizOnix(
    feed(...subjects.map((subject, i) => book(i + 1).replace(main, subject))),
  );
  assert.deepEqual(
    result.data.map((r) => r.productId),
    ["book-1", "book-2", "book-3"],
  );
  assert.equal(result.skipped, 1);
});
test("ONIX rejects malformed XML, unsupported sizes, ambiguous identities and external entities", () => {
  const row = book(1);
  assert.throws(() => parseVizOnix(feed(row, row)), /Duplicate/);
  assert.throws(
    () => parseVizOnix(feed(row.replace("book-1", ""))),
    /record reference/,
  );
  assert.throws(
    () => parseVizOnix(feed(row.replace("9780306406157", "9780306406158"))),
    /ISBN/,
  );
  assert.throws(
    () => parseVizOnix(feed(row).replace("</ONIXMessage>", "")),
    /unclosed/,
  );
  assert.throws(
    () =>
      parseVizOnix(
        '<!DOCTYPE ONIXMessage [<!ENTITY x SYSTEM "file:///not-readable">]>' +
          feed(row),
      ),
    /DTD/,
  );
  assert.throws(() => parseVizOnix("x".repeat(maxFeedBytes + 1)), /8 MiB/);
  assert.throws(
    () => parseVizOnix(feed(row).replace('release="2.1"', 'release="3.0"')),
    /2.1/,
  );
});
test("missing identifiers and unofficial URLs retain their uncertainty", () => {
  const r = parseVizOnix(
    feed(
      book(1)
        .replace(/<SeriesIdentifier>.*?<\/SeriesIdentifier>/, "")
        .replace(/<ProductIdentifier>.*?<\/ProductIdentifier>/, "")
        .replace("www.viz.com", "www.viz.com.example.org")
        .replace(/<PublicationDate>.*?<\/PublicationDate>/, ""),
    ),
  ).data[0];
  assert.equal(r.seriesId, "record:book-1");
  assert.equal(r.isbn, null);
  assert.equal(r.date, null);
  assert.equal(r.sourceUrl, null);
});
test("local authorized supplier file produces immutable artifact provenance and an observation timestamp", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manga-onix-"));
  const filename = join(dir, "received.xml");
  try {
    const xml = feed(book(1), book(2).replace("20270309", "20280610"));
    await writeFile(filename, xml);
    const before = Date.now();
    const result = await createVizOnix(filename).getCalendar!({
      from: "2027-01-01",
      to: "2027-12-31",
    });
    assert.equal(
      result.sourceUrl,
      "urn:sha256:" + createHash("sha256").update(xml).digest("hex"),
    );
    assert.ok(Date.parse(result.fetchedAt) >= before);
    assert.ok(Date.parse(result.fetchedAt) <= Date.now());
    assert.deepEqual(
      result.data.map((r) => r.productId),
      ["book-1"],
    );
    await writeFile(
      filename,
      feed(
        "<Product><RecordReference>book-1</RecordReference><NotificationType>05</NotificationType></Product>",
      ),
    );
    await assert.rejects(
      createVizOnix(filename).getCalendar!({
        from: "2027-01-01",
        to: "2027-12-31",
      }),
      /withdrawal requires reconciliation/,
    );
    await writeFile(filename, Buffer.alloc(maxFeedBytes + 1));
    await assert.rejects(
      createVizOnix(filename).getCalendar!({
        from: "2027-01-01",
        to: "2027-12-31",
      }),
      /8 MiB/,
    );
  } finally {
    await rm(filename, { force: true });
    await rm(dir, { recursive: true });
  }
});
