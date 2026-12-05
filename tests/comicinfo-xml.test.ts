import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SaxesParser } from "saxes";
import {
  AGE_RATING,
  COMICINFO_FIELDS,
  COMICINFO_SCHEMA,
  ComicInfoPolicyError,
  ComicInfoValidationError,
  ELEMENT_ORDER,
  FIELD_DEFAULTS,
  MANGA,
  PAGE_ATTRIBUTES,
  PAGE_TYPE,
  YES_NO,
  mergeComicInfo,
  parseComicInfo,
  serializeComicInfo,
  validateComicInfo,
  validateComicInfoXml,
  withoutUnrepresentable,
  type ComicInfoDocument,
} from "../packages/comicinfo";

const utf8 = (s: string) => new TextEncoder().encode(s);
const parsed = (xml: string | Uint8Array) => {
  const result = parseComicInfo(typeof xml === "string" ? utf8(xml) : xml);
  assert.equal(result.status, "parsed", JSON.stringify(result));
  return (result as Extract<typeof result, { status: "parsed" }>).document;
};

test("the schema table matches the vendored, pinned ComicInfo v2.0 XSD element for element", () => {
  const xsdPath = fileURLToPath(
    new URL(
      `../packages/comicinfo/${COMICINFO_SCHEMA.xsdFile}`,
      import.meta.url,
    ),
  );
  const xsd = readFileSync(xsdPath);
  assert.equal(
    createHash("sha256").update(xsd).digest("hex"),
    COMICINFO_SCHEMA.xsdSha256,
    "vendored XSD changed",
  );

  const sequences: Record<string, [string, string][]> = {};
  const defaults: Record<string, string> = {};
  const attributes: Record<string, [string, string][]> = {};
  const enumerations: Record<string, string[]> = {};
  const stack: { name: string; attrs: Record<string, string> }[] = [];
  const parser = new SaxesParser();
  parser.on("opentag", (tag) => {
    const attrs = tag.attributes as Record<string, string>;
    const outer = [...stack]
      .reverse()
      .find(
        (s) =>
          (s.name === "xs:complexType" || s.name === "xs:simpleType") &&
          s.attrs.name,
      )?.attrs.name;
    if (
      tag.name === "xs:element" &&
      stack.some((s) => s.name === "xs:sequence") &&
      outer
    ) {
      (sequences[outer] ??= []).push([attrs.name, attrs.type]);
      if (outer === "ComicInfo" && attrs.default !== undefined)
        defaults[attrs.name] = attrs.default;
    }
    if (tag.name === "xs:attribute" && outer)
      (attributes[outer] ??= []).push([attrs.name, attrs.type]);
    if (tag.name === "xs:enumeration" && outer)
      (enumerations[outer] ??= []).push(attrs.value);
    stack.push({ name: tag.name, attrs });
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.write(xsd.toString("utf8")).close();

  const kinds: Record<string, string> = {
    "xs:string": "string",
    "xs:int": "int",
    YesNo: "YesNo",
    Manga: "Manga",
    AgeRating: "AgeRating",
    Rating: "Rating",
  };
  const expected = sequences.ComicInfo.map(([name, type]) => [
    name,
    name === "Pages" ? "ArrayOfComicPageInfo" : kinds[type],
  ]);
  assert.deepEqual(
    ELEMENT_ORDER,
    expected.map(([name]) => name),
  );
  assert.deepEqual(
    COMICINFO_FIELDS.map(([name, kind]) => [name, kind]),
    expected.filter(([name]) => name !== "Pages"),
  );
  assert.deepEqual(sequences.ArrayOfComicPageInfo, [["Page", "ComicPageInfo"]]);
  const attributeKinds: Record<string, string> = {
    "xs:int": "int",
    "xs:boolean": "boolean",
    "xs:long": "long",
    "xs:string": "string",
    ComicPageType: "ComicPageType",
  };
  assert.deepEqual(
    PAGE_ATTRIBUTES.map(([name, kind]) => [name, kind]),
    attributes.ComicPageInfo.map(([name, type]) => [
      name,
      attributeKinds[type],
    ]),
  );
  assert.deepEqual({ ...FIELD_DEFAULTS }, defaults);
  assert.deepEqual([...YES_NO], enumerations.YesNo);
  assert.deepEqual([...MANGA], enumerations.Manga);
  assert.deepEqual([...AGE_RATING], enumerations.AgeRating);
  assert.deepEqual([...PAGE_TYPE], enumerations.ComicPageType);
});

const FULL = `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <Title>The First Step</Title>
  <Series>Example Series</Series>
  <Number>1.5</Number>
  <Count>12</Count>
  <Year>2026</Year>
  <Month>5</Month>
  <Writer>A. Author</Writer>
  <Publisher>Example Press</Publisher>
  <Web>https://example.test/series/1</Web>
  <PageCount>3</PageCount>
  <LanguageISO>en</LanguageISO>
  <BlackAndWhite>Yes</BlackAndWhite>
  <Manga>YesAndRightToLeft</Manga>
  <AgeRating>Teen</AgeRating>
  <Pages>
    <Page Image="0" Type="FrontCover" ImageSize="123456" />
    <Page Image="1" DoublePage="true" Type="Story Preview" />
    <Page Image="2" ImageWidth="800" ImageHeight="1200" />
  </Pages>
  <CommunityRating>4.25</CommunityRating>
</ComicInfo>`;

test("a valid ComicInfo.xml is read with typed values; Number stays text", () => {
  const document = parsed(FULL);
  assert.deepEqual(document.fields, {
    Title: "The First Step",
    Series: "Example Series",
    Number: "1.5",
    Count: 12,
    Year: 2026,
    Month: 5,
    Writer: "A. Author",
    Publisher: "Example Press",
    Web: "https://example.test/series/1",
    PageCount: 3,
    LanguageISO: "en",
    BlackAndWhite: "Yes",
    Manga: "YesAndRightToLeft",
    AgeRating: "Teen",
    CommunityRating: "4.25",
  });
  assert.deepEqual(document.pages, [
    { Image: 0, Type: ["FrontCover"], ImageSize: "123456" },
    { Image: 1, DoublePage: true, Type: ["Story", "Preview"] },
    { Image: 2, ImageWidth: 800, ImageHeight: 1200 },
  ]);
  assert.deepEqual(document.unknown, []);
  assert.deepEqual(document.invalid, []);
  assert.deepEqual(validateComicInfo(document), []);
  // "007" keeps its leading zeros: no lossy numeric cast.
  assert.equal(
    parsed("<ComicInfo><Number>007</Number></ComicInfo>").fields.Number,
    "007",
  );
});

test("empty and whitespace-only documents are reported as empty, not invalid", () => {
  assert.equal(parseComicInfo(new Uint8Array()).status, "empty");
  assert.equal(parseComicInfo(utf8("  \n\t ")).status, "empty");
  assert.deepEqual(parsed("<ComicInfo/>"), {
    fields: {},
    unknown: [],
    invalid: [],
  });
});

test("non-ASCII text survives UTF-8, UTF-16 with and without a BOM, and a declared 8-bit encoding", () => {
  const xml = `<?xml version="1.0"?><ComicInfo><Series>進撃の巨人 — Ōkami «Ünïcödé» 🐉</Series></ComicInfo>`;
  const series = "進撃の巨人 — Ōkami «Ünïcödé» 🐉";
  assert.equal(parsed(xml).fields.Series, series);
  assert.equal(
    parsed(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(xml)]))
      .fields.Series,
    series,
  );
  const le = Buffer.from(
    xml.replace(
      '<?xml version="1.0"?>',
      '<?xml version="1.0" encoding="utf-16"?>',
    ),
    "utf16le",
  );
  assert.equal(
    parsed(Buffer.concat([Buffer.from([0xff, 0xfe]), le])).fields.Series,
    series,
  );
  assert.equal(parsed(le).fields.Series, series);
  const be = Buffer.from(le).swap16();
  assert.equal(
    parsed(Buffer.concat([Buffer.from([0xfe, 0xff]), be])).fields.Series,
    series,
  );
  const latin1 = Buffer.from(
    '<?xml version="1.0" encoding="ISO-8859-1"?><ComicInfo><Series>Café Noël</Series></ComicInfo>',
    "latin1",
  );
  assert.equal(parsed(latin1).fields.Series, "Café Noël");
  assert.equal(
    parseComicInfo(Buffer.from([0x3c, 0x43, 0xff, 0xfe, 0xfd])).status,
    "invalid",
    "undecodable UTF-8",
  );
});

test("namespaced and out-of-order elements are read tolerantly", () => {
  const document = parsed(
    `<ci:ComicInfo xmlns:ci="urn:example"><ci:Number>3</ci:Number><ci:Series>S</ci:Series></ci:ComicInfo>`,
  );
  assert.deepEqual(document.fields, { Number: "3", Series: "S" });
});

test("unknown elements and attributes are listed, not lost; invalid values keep their raw text", () => {
  const document = parsed(`<ComicInfo Foo="bar">
    <Series>S</Series><Tags>action, comedy</Tags><GTIN>9780000000000</GTIN>
    <Volume>two</Volume><Manga>Sometimes</Manga><Series>Duplicate</Series>
    <Pages><Page Image="0" Rotation="90"/><Page Type="Story"/><Extra>x</Extra></Pages>
    <CommunityRating>4.125</CommunityRating>
  </ComicInfo>`);
  assert.equal(document.fields.Series, "S");
  assert.deepEqual(document.unknown, [
    { path: "@Foo", value: "bar" },
    { path: "Tags", value: "action, comedy" },
    { path: "GTIN", value: "9780000000000" },
    { path: "Pages/Page[1]@Rotation", value: "90" },
    { path: "Pages/Extra", value: "x" },
  ]);
  assert.deepEqual(
    document.invalid.map((i) => [i.path, i.raw]),
    [
      ["Volume", "two"],
      ["Manga", "Sometimes"],
      ["Series[2]", "Duplicate"],
      ["Pages/Page[2]", ""],
      ["CommunityRating", "4.125"],
    ],
  );
  assert.ok(validateComicInfo(document).length >= 9);
});

test("attributes, forbidden children, stray text and duplicates are kept as evidence, so a write must drop them explicitly", () => {
  const document = parsed(`<ComicInfo>stray
    <Series UserNote="keep">S</Series><Series>Second</Series>
    <Pages>loose<Page Image="0">inside<Extra Kind="k">keep <b>this</b></Extra></Page></Pages>
  </ComicInfo>`);
  assert.equal(document.fields.Series, "S");
  assert.deepEqual(
    document.unknown.map((u) => [u.path, u.value.trim()]),
    [
      ["#text", "stray"],
      ["Series@UserNote", "keep"],
      ["Pages#text", "loose"],
      ["Pages/Page[1]#text", "inside"],
      ["Pages/Page[1]/Extra@Kind", "k"],
      ["Pages/Page[1]/Extra", "keep this"],
    ],
  );
  assert.deepEqual(
    document.invalid.map((i) => [i.path, i.raw]),
    [["Series[2]", "Second"]],
  );
  assert.deepEqual(document.pages, [{ Image: 0 }]);
  assert.throws(() => serializeComicInfo(document), ComicInfoValidationError);
  const merged = mergeComicInfo(document, { Number: "1" }).document;
  assert.throws(
    () => serializeComicInfo(merged),
    ComicInfoValidationError,
    "a merge carries the evidence over",
  );
  const { dropped } = withoutUnrepresentable(merged);
  assert.deepEqual(
    dropped.map((d) => d.path),
    [
      "#text",
      "Series@UserNote",
      "Pages#text",
      "Pages/Page[1]#text",
      "Pages/Page[1]/Extra@Kind",
      "Pages/Page[1]/Extra",
      "Series[2]",
    ],
  );
  assert.deepEqual(
    parsed("<ComicInfo>\n  <Series>S</Series>\n</ComicInfo>").unknown,
    [],
    "whitespace between elements is not evidence",
  );
});

test("the strict validator resolves namespaces at every depth and decodes like the reader", () => {
  for (const xml of [
    `<ComicInfo xmlns="urn:other"><Series>S</Series></ComicInfo>`,
    `<ComicInfo><Series xmlns="urn:other">S</Series></ComicInfo>`,
    `<ComicInfo><Pages><p:Page xmlns:p="urn:other" Image="0"/></Pages></ComicInfo>`,
    `<ComicInfo xmlns:o="urn:other"><Pages><Page Image="0" o:Image="1"/></Pages></ComicInfo>`,
  ]) {
    assert.ok(
      validateComicInfoXml(utf8(xml)).some((p) =>
        p.message.includes("namespace"),
      ),
      xml,
    );
  }
  assert.deepEqual(
    validateComicInfoXml(
      utf8(
        `<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="ComicInfo.xsd"><Series>S</Series></ComicInfo>`,
      ),
    ),
    [],
  );
  const xml = `<?xml version="1.0" encoding="utf-16"?><ComicInfo><Series>進撃</Series></ComicInfo>`;
  const le = Buffer.from(xml, "utf16le");
  assert.deepEqual(
    validateComicInfoXml(Buffer.concat([Buffer.from([0xff, 0xfe]), le])),
    [],
  );
  assert.deepEqual(validateComicInfoXml(Buffer.from(le).swap16()), []);
  assert.deepEqual(
    validateComicInfoXml(
      Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><ComicInfo><Series>Café</Series></ComicInfo>',
        "latin1",
      ),
    ),
    [],
  );
});

test("empty elements take their XSD defaults; ratings and enumerations accept only XSD whitespace", () => {
  const document = parsed(
    "<ComicInfo><Series/><Count/><Manga/><BlackAndWhite></BlackAndWhite><AgeRating/><PageCount/></ComicInfo>",
  );
  assert.deepEqual(document.fields, {
    Series: "",
    Count: -1,
    Manga: "Unknown",
    BlackAndWhite: "Unknown",
    AgeRating: "Unknown",
    PageCount: 0,
  });
  assert.deepEqual(document.invalid, []);
  assert.deepEqual(
    parsed("<ComicInfo><CommunityRating/></ComicInfo>").invalid.map(
      (i) => i.path,
    ),
    ["CommunityRating"],
    "CommunityRating has no default",
  );
  assert.deepEqual(
    validateComicInfoXml(utf8("<ComicInfo><Count/><Manga/></ComicInfo>")),
    [],
  );

  for (const bad of ["\u000b4.5", "4.5\u000c", "\u00a04.5"]) {
    const doc = { fields: { CommunityRating: bad }, unknown: [], invalid: [] };
    assert.ok(validateComicInfo(doc).length > 0, JSON.stringify(bad));
    assert.throws(() => serializeComicInfo(doc), ComicInfoValidationError);
  }
  assert.deepEqual(
    validateComicInfo({
      fields: { CommunityRating: " 4.5\n" },
      unknown: [],
      invalid: [],
    }),
    [],
  );

  assert.equal(
    parsed("<ComicInfo><Manga> Yes </Manga></ComicInfo>").fields.Manga,
    "Yes",
    "the reader is tolerant",
  );
  assert.ok(
    validateComicInfoXml(
      utf8("<ComicInfo><Manga> Yes </Manga></ComicInfo>"),
    ).some((p) => p.path === "Manga"),
    "strict validation checks the value as written",
  );
  assert.deepEqual(
    validateComicInfoXml(utf8("<ComicInfo><Manga>Yes</Manga></ComicInfo>")),
    [],
  );
});

test("attribute namespaces are resolved: rebound prefixes, xsi:nil and prefixed Page attributes are kept as evidence", () => {
  const rebound = parsed(
    '<ComicInfo xmlns:xsi="urn:user-notes" xsi:Note="keep"><Series>S</Series></ComicInfo>',
  );
  assert.deepEqual(rebound.unknown, [{ path: "@xsi:Note", value: "keep" }]);
  assert.deepEqual(
    parsed('<ComicInfo xmlns:xsi="urn:user-notes" xsi:schemaLocation="keep"/>')
      .unknown,
    [{ path: "@xsi:schemaLocation", value: "keep" }],
    "only the real schema-instance namespace makes a schema-location hint",
  );

  const XSI = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
  const hinted = parsed(
    `<ComicInfo ${XSI} xsi:noNamespaceSchemaLocation="ComicInfo.xsd"><Series>S</Series></ComicInfo>`,
  );
  assert.deepEqual(
    hinted.unknown,
    [],
    "schema-location hints carry no metadata",
  );

  const nil = `<ComicInfo ${XSI}><Series xsi:nil="true">S</Series></ComicInfo>`;
  assert.deepEqual(parsed(nil).unknown, [
    { path: "Series@xsi:nil", value: "true" },
  ]);
  assert.ok(
    validateComicInfoXml(utf8(nil)).some((p) => p.path === "Series@xsi:nil"),
  );

  const page = parsed(
    '<ComicInfo xmlns:o="urn:other"><Pages><Page Image="0" o:Image="1"/></Pages></ComicInfo>',
  );
  assert.deepEqual(page.pages, [{ Image: 0 }]);
  assert.deepEqual(page.unknown, [
    { path: "Pages/Page[1]@o:Image", value: "1" },
  ]);
  assert.throws(() => serializeComicInfo(page), ComicInfoValidationError);

  assert.equal(
    parseComicInfo(utf8("<ComicInfo><x:Series>S</x:Series></ComicInfo>"))
      .status,
    "invalid",
    "an unbound prefix is not namespace-well-formed",
  );
});

test("DTDs and entities are refused (XXE, billion laughs); malformed XML and wrong roots are invalid", () => {
  const xxe = `<?xml version="1.0"?><!DOCTYPE ComicInfo [<!ENTITY x SYSTEM "file:///etc/passwd">]><ComicInfo><Series>&x;</Series></ComicInfo>`;
  assert.equal(parseComicInfo(utf8(xxe)).status, "unsafe");
  const laughs = `<!DOCTYPE l [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]><ComicInfo><Series>&b;</Series></ComicInfo>`;
  assert.equal(parseComicInfo(utf8(laughs)).status, "unsafe");
  assert.equal(
    parseComicInfo(utf8("<ComicInfo><Series>&undefined;</Series></ComicInfo>"))
      .status,
    "invalid",
  );
  assert.equal(
    parseComicInfo(utf8("<ComicInfo><Series>open")).status,
    "invalid",
  );
  assert.equal(
    parseComicInfo(utf8("<Book><Series>S</Series></Book>")).status,
    "invalid",
  );
  assert.equal(
    parseComicInfo(utf8("<ComicInfo/>".padEnd(2_000_000, " ")), {
      maxBytes: 1_000_000,
    }).status,
    "unsafe",
  );
});

test("serialized XML is UTF-8 in schema order, escaped, and validates against the pinned schema", () => {
  const document: ComicInfoDocument = {
    fields: {
      CommunityRating: "3.5",
      Manga: "No",
      Series: "Tom & Jerry <Deluxe>",
      Title: "Line 1\r\nLine 2",
      Year: 2025,
      Summary: "日本語 ✓",
    },
    pages: [{ Image: 0, Type: ["FrontCover", "Story"], Key: 'say "hi"\n' }],
    unknown: [],
    invalid: [],
  };
  const xml = serializeComicInfo(document);
  const text = new TextDecoder().decode(xml);
  assert.ok(text.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
  const order = [...text.matchAll(/^ {2}<(\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(order, [
    "Title",
    "Series",
    "Summary",
    "Year",
    "Manga",
    "Pages",
    "CommunityRating",
  ]);
  assert.match(text, /<Series>Tom &amp; Jerry &lt;Deluxe&gt;<\/Series>/);
  assert.deepEqual(validateComicInfoXml(xml), []);
  const back = parsed(xml);
  assert.deepEqual(
    back,
    document,
    "round trip preserves every value, including CR and attribute newlines",
  );
});

test("the strict validator rejects unknown elements, wrong order, duplicates and bad types", () => {
  assert.deepEqual(
    validateComicInfoXml(
      utf8("<ComicInfo><Series>S</Series><Number>1</Number></ComicInfo>"),
    ),
    [],
  );
  assert.ok(
    validateComicInfoXml(
      utf8("<ComicInfo><Number>1</Number><Series>S</Series></ComicInfo>"),
    ).some((p) => p.message.includes("order")),
  );
  assert.ok(
    validateComicInfoXml(utf8("<ComicInfo><Tags>x</Tags></ComicInfo>")).length >
      0,
  );
  assert.ok(
    validateComicInfoXml(
      utf8("<ComicInfo><Series>a</Series><Series>b</Series></ComicInfo>"),
    ).length > 0,
  );
  assert.ok(
    validateComicInfoXml(utf8("<ComicInfo><Year>2026.5</Year></ComicInfo>"))
      .length > 0,
  );
  assert.ok(
    validateComicInfoXml(
      utf8("<ComicInfo><Pages><Page Type='Story'/></Pages></ComicInfo>"),
    ).length > 0,
  );
  assert.ok(
    validateComicInfoXml(utf8("<x:ComicInfo xmlns:x='urn:a'/>")).length > 0,
  );
});

test("serialization refuses unrepresentable content instead of dropping it silently", () => {
  const document = parsed(
    "<ComicInfo><Series>S</Series><Tags>keep me</Tags><Year>soon</Year></ComicInfo>",
  );
  assert.throws(() => serializeComicInfo(document), ComicInfoValidationError);
  assert.throws(
    () =>
      serializeComicInfo({ fields: { Year: 2.5 }, unknown: [], invalid: [] }),
    ComicInfoValidationError,
  );
  assert.throws(
    () =>
      serializeComicInfo({
        fields: { Series: "bad \u0001 char" },
        unknown: [],
        invalid: [],
      }),
    ComicInfoValidationError,
  );
  assert.throws(
    () =>
      serializeComicInfo({
        fields: { Tags: "x" } as never,
        unknown: [],
        invalid: [],
      }),
    ComicInfoValidationError,
  );
  const { document: clean, dropped } = withoutUnrepresentable(document);
  assert.deepEqual(
    dropped.map((d) => d.path),
    ["Tags", "Year"],
  );
  assert.deepEqual(validateComicInfoXml(serializeComicInfo(clean)), []);
  assert.equal(
    document.unknown.length,
    1,
    "the original document is not modified",
  );
});

test("merging keeps existing values by default, replaces only listed fields, and reports a per-field diff", () => {
  const existing = parsed(
    "<ComicInfo><Series>User Title</Series><Number>01</Number><Notes>mine</Notes><Tags>t</Tags></ComicInfo>",
  );
  const { document, changes } = mergeComicInfo(existing, {
    Series: "Catalog Title",
    Number: "01",
    Publisher: "Example Press",
    Year: 2026,
  });
  assert.deepEqual(document.fields, {
    Series: "User Title",
    Number: "01",
    Notes: "mine",
    Publisher: "Example Press",
    Year: 2026,
  });
  assert.deepEqual(
    changes.map((c) => [c.field, c.action]),
    [
      ["Series", "kept-existing"],
      ["Number", "unchanged"],
      ["Year", "added"],
      ["Publisher", "added"],
    ],
  );
  assert.deepEqual(
    document.unknown,
    [{ path: "Tags", value: "t" }],
    "unknown items are carried over for the writer to decide",
  );
  const replaced = mergeComicInfo(
    existing,
    { Series: "Catalog Title" },
    { replace: ["Series"] },
  );
  assert.equal(replaced.document.fields.Series, "Catalog Title");
  assert.deepEqual(replaced.changes, [
    {
      field: "Series",
      before: "User Title",
      after: "Catalog Title",
      action: "replaced",
    },
  ]);
  assert.equal(
    existing.fields.Series,
    "User Title",
    "the existing document is not modified",
  );
});

test("Manga=YesAndRightToLeft is never a default and needs confirmation; invented elements are refused", () => {
  const { document } = mergeComicInfo(null, { Series: "S" });
  assert.equal(document.fields.Manga, undefined);
  assert.throws(
    () => mergeComicInfo(null, { Manga: "YesAndRightToLeft" }),
    ComicInfoPolicyError,
  );
  assert.equal(
    mergeComicInfo(
      null,
      { Manga: "YesAndRightToLeft" },
      { confirmedRightToLeft: true },
    ).document.fields.Manga,
    "YesAndRightToLeft",
  );
  assert.equal(
    mergeComicInfo(null, { Manga: "No" }).document.fields.Manga,
    "No",
  );
  assert.throws(
    () => mergeComicInfo(null, { ISBN: "9780000000000" } as never),
    ComicInfoPolicyError,
  );
  assert.throws(
    () => mergeComicInfo(null, { GTIN: "9780000000000" } as never),
    ComicInfoPolicyError,
  );
});
