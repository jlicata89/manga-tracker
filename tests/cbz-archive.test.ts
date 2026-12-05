import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { deflateRawSync } from "node:zlib";
import {
  CbzWriteError,
  emptyDocument,
  inspectCbz,
  inspectHandle,
  mergeComicInfo,
  parseComicInfo,
  validateComicInfoXml,
  writeCbzWithComicInfo,
  type CbzInspection,
  type ProblemCode,
} from "../packages/comicinfo";
import {
  readZipDirectory,
  localHeaderProblems,
  inflateEntry,
} from "../packages/comicinfo/zip";
import { open } from "node:fs/promises";
import {
  buildZip,
  comicInfo,
  makePng,
  pages,
  tempWorkspace,
  type BuildOptions,
  type FixtureEntry,
} from "./support/zip-builder";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const codes = (inspection: CbzInspection) =>
  inspection.problems.filter((p) => p.severity === "error").map((p) => p.code);

async function inspectBuilt(
  entries: FixtureEntry[],
  options?: BuildOptions,
  inspectOptions?: Parameters<typeof inspectCbz>[1],
) {
  const ws = await tempWorkspace();
  try {
    return await inspectCbz(
      await ws.write("fixture.cbz", buildZip(entries, options)),
      inspectOptions,
    );
  } finally {
    await ws.cleanup();
  }
}

async function assertRejected(
  entries: FixtureEntry[],
  code: ProblemCode,
  options?: BuildOptions,
) {
  const inspection = await inspectBuilt(entries, options);
  assert.equal(inspection.valid, false, `expected ${code}`);
  assert.ok(
    codes(inspection).includes(code),
    `expected ${code}, got ${JSON.stringify(inspection.problems)}`,
  );
  return inspection;
}

/** An Info-ZIP Unicode Path extra record (version 1; the CRC of the header name is not checked by readers here). */
function unicodePathExtra(name: string): Buffer {
  const nameBytes = Buffer.from(name);
  const record = Buffer.alloc(9);
  record.writeUInt16LE(0x7075, 0);
  record.writeUInt16LE(5 + nameBytes.length, 2);
  record[4] = 1;
  return Buffer.concat([record, nameBytes]);
}

/** Every page entry's raw (compressed) bytes, in archive order, read independently of the module under test's writer. */
async function rawEntries(path: string) {
  const handle = await open(path, "r");
  try {
    const directory = await readZipDirectory(handle);
    assert.deepEqual(await localHeaderProblems(handle, directory), []);
    const result: {
      name: string;
      crc32: number;
      size: number;
      rawSha256: string;
      dataSha256: string;
    }[] = [];
    for (const entry of directory.entries) {
      const raw = await handle.read(
        Buffer.alloc(entry.compressedSize),
        0,
        entry.compressedSize,
        entry.dataOffset!,
      );
      const data: Buffer[] = [];
      await inflateEntry(handle, entry, (c) => data.push(c));
      result.push({
        name: entry.name,
        crc32: entry.crc32,
        size: entry.uncompressedSize,
        rawSha256: sha256(raw.buffer),
        dataSha256: sha256(Buffer.concat(data)),
      });
    }
    return result;
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Inspection of valid archives
// ---------------------------------------------------------------------------------------------------------------------

test("a valid CBZ is inspected: verified contents, pages in natural reading order, ComicInfo parsed", async () => {
  const entries: FixtureEntry[] = [
    { name: "pages/", data: Buffer.alloc(0), method: 0 },
    { name: "pages/page10.png", data: makePng(10), method: 0 },
    { name: "pages/page2.png", data: makePng(2) },
    { name: "pages/Page1.PNG", data: makePng(1) },
    { name: "notes.txt", data: Buffer.from("not a page") },
    comicInfo(
      '<ComicInfo><Series>Example</Series><Number>1</Number><Pages><Page Image="0" Type="FrontCover"/></Pages></ComicInfo>',
    ),
  ];
  const inspection = await inspectBuilt(entries);
  assert.equal(inspection.valid, true, JSON.stringify(inspection.problems));
  assert.equal(inspection.contentsVerified, true);
  assert.deepEqual(
    inspection.pages.map((p) => [p.index, p.name]),
    [
      [0, "pages/Page1.PNG"],
      [1, "pages/page2.png"],
      [2, "pages/page10.png"],
    ],
  );
  assert.equal(inspection.comicInfo.status, "parsed");
  assert.equal(inspection.comicInfo.document?.fields.Series, "Example");
  assert.deepEqual(inspection.problems, []);
});

test("a missing, empty, unreadable or unsafe ComicInfo.xml is reported without making the pages invalid", async () => {
  const absent = await inspectBuilt(pages(2));
  assert.equal(absent.valid, true);
  assert.equal(absent.comicInfo.status, "absent");

  const empty = await inspectBuilt([...pages(2), comicInfo("")]);
  assert.equal(empty.valid, true);
  assert.equal(empty.comicInfo.status, "empty");

  const broken = await inspectBuilt([
    ...pages(2),
    comicInfo("<ComicInfo><Series>"),
  ]);
  assert.equal(broken.valid, true);
  assert.equal(broken.comicInfo.status, "invalid");
  assert.ok(
    broken.problems.some(
      (p) => p.code === "comicinfo-invalid" && p.severity === "warning",
    ),
  );

  const xxe = await inspectBuilt([
    ...pages(2),
    comicInfo(
      '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><ComicInfo><Series>&e;</Series></ComicInfo>',
    ),
  ]);
  assert.equal(xxe.comicInfo.status, "unsafe");
  assert.equal(xxe.comicInfo.document, undefined);

  const nested = await inspectBuilt([
    ...pages(1),
    { name: "extra/ComicInfo.xml", data: Buffer.from("<ComicInfo/>") },
  ]);
  assert.equal(nested.comicInfo.status, "absent");
  assert.ok(nested.problems.some((p) => p.code === "comicinfo-not-at-root"));

  const lower = await inspectBuilt([
    ...pages(1),
    {
      name: "comicinfo.xml",
      data: Buffer.from("<ComicInfo><Series>S</Series></ComicInfo>"),
    },
  ]);
  assert.equal(lower.comicInfo.status, "parsed");
  assert.ok(lower.problems.some((p) => p.code === "comicinfo-name-case"));

  const badReference = await inspectBuilt([
    ...pages(2),
    comicInfo('<ComicInfo><Pages><Page Image="5"/></Pages></ComicInfo>'),
  ]);
  assert.ok(
    badReference.problems.some((p) => p.code === "comicinfo-page-reference"),
  );
});

test("non-ASCII names (UTF-8 flagged and legacy code page 437) and non-ASCII ComicInfo are handled", async () => {
  const inspection = await inspectBuilt([
    { name: "第1巻/001 – Ōkami.png", data: makePng(1) },
    {
      name: "x",
      rawName: Buffer.from([0x50, 0x81, 0x67, 0x2e, 0x70, 0x6e, 0x67]),
      utf8: false,
      data: makePng(2),
    }, // "Püg.png" in CP437
    comicInfo("<ComicInfo><Series>進撃 «Ünïcödé»</Series></ComicInfo>"),
  ]);
  assert.equal(inspection.valid, true, JSON.stringify(inspection.problems));
  assert.deepEqual(
    inspection.pages.map((p) => p.name).sort(),
    ["Püg.png", "第1巻/001 – Ōkami.png"].sort(),
  );
  assert.equal(inspection.comicInfo.document?.fields.Series, "進撃 «Ünïcödé»");
});

test("data descriptors and ZIP64 archives are read", async () => {
  const descriptor = await inspectBuilt([
    ...pages(2).map((p) => ({ ...p, dataDescriptor: true })),
    comicInfo("<ComicInfo/>"),
  ]);
  assert.equal(descriptor.valid, true, JSON.stringify(descriptor.problems));
  const zip64 = await inspectBuilt(
    [...pages(3), comicInfo("<ComicInfo><Series>Z</Series></ComicInfo>")],
    { zip64: true },
  );
  assert.equal(zip64.valid, true, JSON.stringify(zip64.problems));
  assert.equal(zip64.pages.length, 3);
  assert.equal(zip64.comicInfo.document?.fields.Series, "Z");
});

test("archive comments and empty archives: comment allowed, no pages is an error", async () => {
  assert.equal(
    (
      await inspectBuilt(pages(1), {
        comment: Buffer.from("scanner group notes"),
      })
    ).valid,
    true,
  );
  await assertRejected([comicInfo("<ComicInfo/>")], "no-pages");
  await assertRejected([], "no-pages");
});

// ---------------------------------------------------------------------------------------------------------------------
// Malicious and corrupt archives
// ---------------------------------------------------------------------------------------------------------------------

test("path traversal and absolute paths are rejected", async () => {
  for (const name of [
    "../escape.png",
    "pages/../../escape.png",
    "..\\escape.png",
    "/etc/passwd.png",
    "\\\\server\\share\\x.png",
    "C:/Windows/x.png",
    "c:x.png",
    "a//b.png",
    "./a.png",
  ]) {
    await assertRejected(
      [...pages(1), { name, data: makePng(9) }],
      "unsafe-path",
    );
  }
  await assertRejected(
    [...pages(1), { name: "a\u0000.png", data: makePng(9) }],
    "invalid-entry-name",
  );
});

test("duplicate entry names are rejected, including case, normalization and trailing-dot collisions", async () => {
  await assertRejected(
    [...pages(1), { name: "001.png", data: makePng(5) }],
    "duplicate-entry",
  );
  await assertRejected(
    [
      { name: "Page.png", data: makePng(1) },
      { name: "page.PNG", data: makePng(2) },
    ],
    "duplicate-entry",
  );
  await assertRejected(
    [
      { name: "é.png", data: makePng(1) },
      { name: "e\u0301.png", data: makePng(2) },
    ],
    "duplicate-entry",
  );
  await assertRejected(
    [
      { name: "a.png", data: makePng(1) },
      { name: "a.png.", data: makePng(2) },
    ],
    "duplicate-entry",
  );
  await assertRejected(
    [
      { name: "dir/a.png", data: makePng(1) },
      { name: "dir\\a.png", data: makePng(2) },
    ],
    "duplicate-entry",
  );
});

test("encrypted entries are rejected (traditional, strong and AES)", async () => {
  await assertRejected(
    [...pages(1), { name: "002.png", data: makePng(2), extraFlags: 0x0001 }],
    "encrypted",
  );
  await assertRejected(
    [...pages(1), { name: "002.png", data: makePng(2), extraFlags: 0x0041 }],
    "encrypted",
  );
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: makePng(2),
        method: 99,
        compressedData: randomBytes(64),
      },
    ],
    "encrypted",
  );
});

test("a truncated or inconsistent central directory is rejected without reading entries", async () => {
  await assertRejected(pages(3), "truncated-central-directory", {
    truncateCentralDirectoryBy: 20,
  });
  await assertRejected(pages(3), "truncated-central-directory", {
    declaredEntryCount: 5,
  });
  const whole = buildZip(pages(3));
  const ws = await tempWorkspace();
  try {
    const cut = await inspectCbz(
      await ws.write("cut.cbz", whole.subarray(0, whole.length - 10)),
    );
    assert.equal(cut.valid, false);
    assert.ok(
      ["not-a-zip", "unexpected-data"].includes(cut.problems[0].code),
      JSON.stringify(cut.problems),
    );
    const notZip = await inspectCbz(
      await ws.write("not.cbz", randomBytes(4096)),
    );
    assert.deepEqual(codes(notZip), ["not-a-zip"]);
  } finally {
    await ws.cleanup();
  }
  // Data before the first entry (polyglot / self-extracting layout with consistent offsets) and after the end record.
  await assertRejected(pages(2), "unexpected-data", {
    prepend: Buffer.from("MZ polyglot prefix"),
  });
  await assertRejected(pages(2), "unexpected-data", {
    append: Buffer.from("trailing"),
  });
});

test("compression-ratio bombs are rejected before any data is inflated", async () => {
  const zeros = Buffer.alloc(32 * 1024 * 1024);
  const bomb = await assertRejected(
    [...pages(1), { name: "002.png", data: zeros }],
    "compression-ratio",
  );
  assert.equal(
    bomb.contentsVerified,
    false,
    "a structurally unsafe archive is never decompressed",
  );
  // The same entry passes when the limits are raised explicitly, so the check is the ratio, not the size.
  const allowed = await inspectBuilt(
    [...pages(1), { name: "002.bin", data: zeros }],
    undefined,
    { limits: { maxCompressionRatio: 100_000 } },
  );
  assert.equal(allowed.valid, true, JSON.stringify(allowed.problems));
});

test("an entry that inflates past its declared size is stopped at the declared size", async () => {
  const actual = Buffer.alloc(8 * 1024 * 1024, 0x41);
  const inspection = await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: actual.subarray(0, 1000),
        compressedData: deflateRawSync(actual),
      },
    ],
    "size-mismatch",
  );
  assert.ok(inspection.problems.some((p) => p.entry === "002.png"));
});

test("size limits: too many entries, an oversized entry and an oversized archive are rejected", async () => {
  const ws = await tempWorkspace();
  try {
    const path = await ws.write("many.cbz", buildZip(pages(30)));
    assert.deepEqual(
      codes(await inspectCbz(path, { limits: { maxEntries: 20 } })),
      ["too-many-entries"],
    );
    assert.ok(
      codes(
        await inspectCbz(path, { limits: { maxEntryUncompressedBytes: 50 } }),
      ).includes("entry-too-large"),
    );
    assert.ok(
      codes(
        await inspectCbz(path, { limits: { maxTotalUncompressedBytes: 1000 } }),
      ).includes("archive-too-large"),
    );
    assert.ok(
      codes(
        await inspectCbz(path, { limits: { maxCentralDirectoryBytes: 100 } }),
      ).includes("central-directory-too-large"),
    );
  } finally {
    await ws.cleanup();
  }
});

test("CRC mismatches, corrupt deflate data and unsupported methods are rejected", async () => {
  await assertRejected(
    [...pages(1), { name: "002.png", data: makePng(2), crc: 0x12345678 }],
    "crc-mismatch",
  );
  await assertRejected(
    [
      ...pages(1),
      { name: "002.png", data: makePng(2), compressedData: randomBytes(200) },
    ],
    "corrupt-data",
  );
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: makePng(2),
        method: 12,
        compressedData: randomBytes(50),
      },
    ],
    "unsupported-compression",
  );
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: makePng(2),
        method: 0,
        declaredUncompressedSize: 10,
      },
    ],
    "size-mismatch",
  );
});

test("local headers that disagree with the central directory, and overlapping entries, are rejected", async () => {
  await assertRejected(
    [
      ...pages(1),
      { name: "002.png", localName: "../evil.png", data: makePng(2) },
    ],
    "local-header-mismatch",
  );
  await assertRejected(
    [
      { name: "001.png", data: makePng(1) },
      { name: "002.png", data: makePng(1), shareLocalHeaderWith: 0 },
    ],
    "overlapping-entries",
  );
});

test("symbolic links and ambiguous Unicode Path fields are rejected", async () => {
  await assertRejected(
    [
      ...pages(1),
      {
        name: "link.png",
        data: Buffer.from("/etc/passwd"),
        method: 0,
        versionMadeBy: 0x0314,
        externalAttributes: (0o120777 << 16) >>> 0,
      },
    ],
    "symlink",
  );
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: makePng(2),
        centralExtra: unicodePathExtra("../../evil.png"),
      },
    ],
    "ambiguous-name",
  );
  assert.equal(
    (
      await inspectBuilt([
        ...pages(1),
        {
          name: "002.png",
          data: makePng(2),
          centralExtra: unicodePathExtra("002.png"),
        },
      ])
    ).valid,
    true,
  );
});

test("malformed extra fields and Unicode Path fields in local headers are rejected", async () => {
  const truncatedRecord = Buffer.from([0x99, 0x99, 0x10, 0x00, 0x01]);
  // A differing Unicode Path record followed by a truncated record must not hide the Unicode Path record.
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: makePng(2),
        centralExtra: Buffer.concat([
          unicodePathExtra("../../escape.png"),
          truncatedRecord,
        ]),
      },
    ],
    "invalid-extra-field",
  );
  await assertRejected(
    [
      ...pages(1),
      { name: "002.png", data: makePng(2), localExtra: truncatedRecord },
    ],
    "invalid-extra-field",
  );
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: makePng(2),
        localExtra: unicodePathExtra("../../escape.png"),
      },
    ],
    "ambiguous-name",
  );
  const malformedUnicodePath = Buffer.from([
    0x75, 0x70, 0x02, 0x00, 0x01, 0x00,
  ]);
  await assertRejected(
    [
      ...pages(1),
      { name: "002.png", data: makePng(2), localExtra: malformedUnicodePath },
    ],
    "invalid-extra-field",
  );
  assert.equal(
    (
      await inspectBuilt([
        ...pages(1),
        {
          name: "002.png",
          data: makePng(2),
          localExtra: unicodePathExtra("002.png"),
          centralExtra: unicodePathExtra("002.png"),
        },
      ])
    ).valid,
    true,
    "a matching Unicode Path field is accepted",
  );
});

test("ZIP64 disk numbers are read and must be zero", async () => {
  const entries = (zip64Disk: number | "missing"): FixtureEntry[] => [
    { ...pages(1)[0], zip64Disk },
    ...pages(2).slice(1),
  ];
  assert.equal((await inspectBuilt(entries(0), { zip64: true })).valid, true);
  await assertRejected(entries(1), "multi-disk", { zip64: true });
  await assertRejected(entries("missing"), "inconsistent-directory", {
    zip64: true,
  });
});

test("an out-of-range ZIP64 size in a local header is reported, not thrown", async () => {
  const huge = Buffer.alloc(20);
  huge.writeUInt16LE(0x0001, 0);
  huge.writeUInt16LE(16, 2);
  huge.writeBigUInt64LE(2n ** 63n, 4);
  huge.writeBigUInt64LE(2n ** 63n, 12);
  await assertRejected(
    [...pages(1), { name: "002.png", data: makePng(2), localExtra: huge }],
    "inconsistent-directory",
    { zip64: true },
  );
});

test("directory entries carrying data are decompressed and verified", async () => {
  await assertRejected(
    [
      ...pages(1),
      {
        name: "pages/",
        data: Buffer.alloc(0),
        compressedData: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
        crc: 0,
      },
    ],
    "corrupt-data",
  );
  await assertRejected(
    [
      ...pages(1),
      {
        name: "pages/",
        data: Buffer.alloc(0),
        compressedData: deflateRawSync(Buffer.alloc(0)),
        crc: 0x12345678,
      },
    ],
    "crc-mismatch",
  );
  const ok = await inspectBuilt([
    { name: "pages/", data: Buffer.alloc(0), method: 0 },
    { name: "deflated/", data: Buffer.alloc(0), method: 8 },
    ...pages(1, "pages/"),
  ]);
  assert.equal(ok.valid, true, JSON.stringify(ok.problems));
  assert.equal(ok.contentsVerified, true);
});

test("data descriptors are parsed in each entry's own size format and checked against the central directory", async () => {
  const described = (overrides: Partial<FixtureEntry> = {}): FixtureEntry[] =>
    pages(2).map((p) => ({ ...p, dataDescriptor: true, ...overrides }));
  for (const options of [{}, { zip64: true }]) {
    const inspection = await inspectBuilt(described(), options);
    assert.equal(inspection.valid, true, JSON.stringify(inspection.problems));
    // No gap warnings: the descriptor length was worked out exactly.
    assert.deepEqual(inspection.problems, []);
  }
  const mixed = await inspectBuilt(described({ localZip64: false }), {
    zip64: true,
  });
  assert.equal(
    mixed.valid,
    true,
    `32-bit descriptors in a ZIP64 archive: ${JSON.stringify(mixed.problems)}`,
  );
  assert.deepEqual(mixed.problems, []);
  await assertRejected(
    described({ descriptorCrc: 0x12345678 }),
    "local-header-mismatch",
  );
  await assertRejected(
    pages(2).map((p) => ({
      ...p,
      dataDescriptor: true,
      centralFlagsXor: 0x0008,
    })),
    "local-header-mismatch",
  );
  await assertRejected(
    pages(2).map((p) => ({ ...p, centralFlagsXor: 0x0008 })),
    "local-header-mismatch",
  );
});

test("compressed bytes after the end of a deflate stream are rejected, closing a compression-ratio bypass", async () => {
  const data = makePng(2);
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data,
        compressedData: Buffer.concat([deflateRawSync(data), Buffer.alloc(64)]),
      },
    ],
    "corrupt-data",
  );
  // 4 MiB of zeros deflates to about 4 KiB (ratio about 1000:1). Padded to 64 KiB, the declared ratio drops under the
  // 100:1 limit, so only the trailing-bytes check catches it.
  const zeros = Buffer.alloc(4 * 1024 * 1024);
  const padded = Buffer.concat([
    deflateRawSync(zeros),
    Buffer.alloc(64 * 1024 - deflateRawSync(zeros).length),
  ]);
  const inspection = await assertRejected(
    [...pages(1), { name: "bomb.png", data: zeros, compressedData: padded }],
    "corrupt-data",
  );
  assert.ok(!codes(inspection).includes("compression-ratio"));
  assert.equal(inspection.contentsVerified, false);
});

test("empty entries are verified too: a deflated entry needs a deflate stream, an empty page is not an image", async () => {
  await assertRejected(
    [
      ...pages(1),
      {
        name: "002.png",
        data: Buffer.alloc(0),
        compressedData: Buffer.alloc(0),
      },
    ],
    "corrupt-data",
  );
  const stored = await inspectBuilt([
    ...pages(1),
    { name: "002.png", data: Buffer.alloc(0), method: 0 },
  ]);
  assert.equal(stored.valid, true, JSON.stringify(stored.problems));
  assert.ok(
    stored.problems.some(
      (p) => p.code === "page-not-image" && p.entry === "002.png",
    ),
  );
});

test("the writer requires right-to-left confirmation for a new YesAndRightToLeft, whatever built the document", async () => {
  const ws = await tempWorkspace();
  try {
    const plain = await ws.write("plain.cbz", buildZip(pages(2)));
    const document = {
      fields: { Series: "S", Manga: "YesAndRightToLeft" as const },
      unknown: [],
      invalid: [],
    };
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: plain,
        destinationPath: ws.path("refused.cbz"),
        document,
      }),
      /confirmedRightToLeft/,
    );
    await assert.rejects(stat(ws.path("refused.cbz")));
    await writeCbzWithComicInfo({
      sourcePath: plain,
      destinationPath: ws.path("confirmed.cbz"),
      document,
      confirmedRightToLeft: true,
    });
    const already = await ws.write(
      "already.cbz",
      buildZip([
        ...pages(2),
        comicInfo("<ComicInfo><Manga>YesAndRightToLeft</Manga></ComicInfo>"),
      ]),
    );
    await writeCbzWithComicInfo({
      sourcePath: already,
      destinationPath: ws.path("kept.cbz"),
      document,
    });
    assert.equal(
      (await inspectCbz(ws.path("kept.cbz"))).comicInfo.document?.fields.Manga,
      "YesAndRightToLeft",
      "an existing value is kept without confirmation",
    );
  } finally {
    await ws.cleanup();
  }
});

test("a disk read error is thrown, never reported as a corrupt archive", async () => {
  const ws = await tempWorkspace();
  try {
    const path = await ws.write("fixture.cbz", buildZip(pages(3)));
    const real = await open(path, "r");
    try {
      // A handle that behaves like the real one but fails its nth read, as a failing disk or share would.
      const failingAt = (n: number) => {
        let calls = 0;
        return new Proxy(real, {
          get(target, property) {
            if (property === "read")
              return (...args: Parameters<typeof target.read>) => {
                if (++calls === n)
                  throw Object.assign(new Error("EIO: i/o error, read"), {
                    code: "EIO",
                    errno: -5,
                    syscall: "read",
                  });
                return target.read(...args);
              };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      };
      let total = 0;
      const counting = new Proxy(real, {
        get(target, property) {
          if (property === "read")
            return (...args: Parameters<typeof target.read>) => {
              total++;
              return target.read(...args);
            };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      assert.equal((await inspectHandle(counting, path)).valid, true);
      // The last read verifies page contents, where decompression errors are caught as corrupt data.
      await assert.rejects(inspectHandle(failingAt(total), path), {
        code: "EIO",
      });
    } finally {
      await real.close();
    }
  } finally {
    await ws.cleanup();
  }
});

test("hidden files are not pages, and files with an image extension but no image data are flagged", async () => {
  const inspection = await inspectBuilt([
    ...pages(2),
    { name: "__MACOSX/._001.png", data: Buffer.from("resource fork") },
    { name: ".DS_Store", data: Buffer.from("x") },
    { name: "003.jpg", data: Buffer.from("not really a jpeg") },
  ]);
  assert.equal(inspection.valid, true);
  assert.deepEqual(
    inspection.pages.map((p) => p.name),
    ["001.png", "002.png", "003.jpg"],
  );
  assert.deepEqual(
    inspection.problems.map((p) => [p.code, p.entry]),
    [
      ["page-not-image", "003.jpg"],
      ["ignored-entry", "__MACOSX/._001.png"],
      ["ignored-entry", ".DS_Store"],
    ],
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// Copy-on-write writer
// ---------------------------------------------------------------------------------------------------------------------

test("writing ComicInfo copies every page byte for byte in order, replaces only ComicInfo.xml, and validates", async () => {
  const ws = await tempWorkspace();
  try {
    const original = buildZip(
      [
        { name: "001.png", data: makePng(1), method: 0 },
        comicInfo(
          "<ComicInfo><Series>User Series</Series><Notes>keep</Notes></ComicInfo>",
        ),
        { name: "002.png", data: makePng(2) },
        { name: "003.png", data: makePng(3), dataDescriptor: true },
        { name: "credits.txt", data: Buffer.from("scan notes") },
      ],
      { comment: Buffer.from("archive comment") },
    );
    const source = await ws.write("source.cbz", original);
    const before = await inspectCbz(source);
    const { document, changes } = mergeComicInfo(before.comicInfo.document!, {
      Series: "Catalog Series",
      Number: "1",
      Publisher: "Example Press",
      Year: 2026,
      Month: 5,
    });
    assert.equal(
      changes.find((c) => c.field === "Series")?.action,
      "kept-existing",
    );
    const result = await writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: ws.path("out.cbz"),
      document,
    });

    assert.deepEqual(
      await readFile(source),
      original,
      "the source archive is untouched",
    );
    assert.equal(result.replacedComicInfo, true);
    assert.equal(result.copiedEntries, 4);
    const written = await readFile(result.destinationPath);
    assert.equal(result.sha256, sha256(written));
    assert.equal(result.size, written.length);

    const a = await rawEntries(source);
    const b = await rawEntries(result.destinationPath);
    assert.deepEqual(
      b.map((e) => e.name),
      a.map((e) => e.name),
      "same entries in the same order; ComicInfo.xml keeps its position",
    );
    for (let i = 0; i < a.length; i++) {
      if (a[i].name === "ComicInfo.xml") continue;
      assert.deepEqual(
        b[i],
        a[i],
        `entry ${a[i].name} is byte-identical (compressed and uncompressed)`,
      );
    }
    const after = await inspectCbz(result.destinationPath);
    assert.equal(after.valid, true, JSON.stringify(after.problems));
    assert.deepEqual(
      after.pages,
      before.pages,
      "pages, order, sizes and CRCs unchanged",
    );
    assert.deepEqual(after.comicInfo.document?.fields, {
      Series: "User Series",
      Number: "1",
      Notes: "keep",
      Publisher: "Example Press",
      Year: 2026,
      Month: 5,
    });

    const handle = await open(result.destinationPath, "r");
    try {
      const directory = await readZipDirectory(handle);
      assert.deepEqual(directory.comment, Buffer.from("archive comment"));
      await localHeaderProblems(handle, directory);
      const xml: Buffer[] = [];
      await inflateEntry(
        handle,
        directory.entries.find((e) => e.name === "ComicInfo.xml")!,
        (c) => xml.push(c),
      );
      assert.deepEqual(
        validateComicInfoXml(Buffer.concat(xml)),
        [],
        "the written XML validates against the pinned schema",
      );
    } finally {
      await handle.close();
    }
  } finally {
    await ws.cleanup();
  }
});

test("ComicInfo.xml is appended when absent, and non-ASCII metadata round-trips", async () => {
  const ws = await tempWorkspace();
  try {
    const source = await ws.write(
      "source.cbz",
      buildZip([...pages(3), { name: "第1巻/表紙.png", data: makePng(7) }]),
    );
    const { document } = mergeComicInfo(
      null,
      {
        Series: "進撃の巨人",
        Title: "Ōkami «Ünïcödé» 🐉",
        Manga: "YesAndRightToLeft",
      },
      { confirmedRightToLeft: true },
    );
    const result = await writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: ws.path("out.cbz"),
      document,
      confirmedRightToLeft: true,
    });
    assert.equal(result.replacedComicInfo, false);
    const a = await rawEntries(source);
    const b = await rawEntries(result.destinationPath);
    assert.deepEqual(
      b.slice(0, a.length),
      a,
      "every original entry first, unchanged and in order",
    );
    assert.equal(b.at(-1)?.name, "ComicInfo.xml");
    const after = await inspectCbz(result.destinationPath);
    assert.deepEqual(after.comicInfo.document?.fields, {
      Series: "進撃の巨人",
      Title: "Ōkami «Ünïcödé» 🐉",
      Manga: "YesAndRightToLeft",
    });
  } finally {
    await ws.cleanup();
  }
});

test("the writer never edits in place, never overwrites, and refuses unsafe sources", async () => {
  const ws = await tempWorkspace();
  try {
    const original = buildZip(pages(2));
    const source = await ws.write("source.cbz", original);
    const document = mergeComicInfo(null, { Series: "S" }).document;
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: source,
        destinationPath: source,
        document,
      }),
      CbzWriteError,
    );
    const existing = await ws.write(
      "existing.cbz",
      Buffer.from("do not overwrite"),
    );
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: source,
        destinationPath: existing,
        document,
      }),
      /never overwritten/,
    );
    assert.equal((await readFile(existing)).toString(), "do not overwrite");
    assert.deepEqual(await readFile(source), original);

    const unsafe = await ws.write(
      "unsafe.cbz",
      buildZip([...pages(1), { name: "../evil.png", data: makePng(2) }]),
    );
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: unsafe,
        destinationPath: ws.path("out-unsafe.cbz"),
        document,
      }),
      /not safe to copy/,
    );
    await assert.rejects(
      stat(ws.path("out-unsafe.cbz")),
      "no output is left behind",
    );
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: source,
        destinationPath: ws.path("missing-dir/out.cbz"),
        document,
      }),
    );
  } finally {
    await ws.cleanup();
  }
});

test("a failed write never creates the destination and leaves no staging behind", async () => {
  const ws = await tempWorkspace();
  try {
    const source = await ws.write("source.cbz", buildZip(pages(2)));
    const keep = await ws.write("keep.cbz", Buffer.from("unrelated"));
    // The source fits the entry limit; the output, with ComicInfo.xml appended, does not, so verification fails.
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: source,
        destinationPath: ws.path("out.cbz"),
        document: mergeComicInfo(null, { Series: "S" }).document,
        limits: { maxEntries: 2 },
      }),
      /does not validate/,
    );
    assert.deepEqual(
      (await readdir(ws.dir)).sort(),
      ["keep.cbz", "source.cbz"],
      "no destination and no staging directory",
    );
    assert.equal((await readFile(keep)).toString(), "unrelated");

    await writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: ws.path("out.cbz"),
      document: mergeComicInfo(null, { Series: "S" }).document,
    });
    assert.deepEqual(
      (await readdir(ws.dir)).sort(),
      ["keep.cbz", "out.cbz", "source.cbz"],
      "a successful write leaves only the destination",
    );
  } finally {
    await ws.cleanup();
  }
});

test("a file that appears at the destination during the write is never replaced or deleted", async () => {
  const ws = await tempWorkspace();
  try {
    // Large enough that writing and verifying take far longer than noticing the staging directory.
    const big = Array.from({ length: 12 }, (_, i): FixtureEntry => ({
      name: `${String(i + 1).padStart(3, "0")}.png`,
      data: Buffer.concat([makePng(i + 1), randomBytes(2 * 1024 * 1024)]),
      method: 0,
    }));
    const source = await ws.write("source.cbz", buildZip(big));
    const destination = ws.path("out.cbz");
    const writing = writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: destination,
      document: mergeComicInfo(null, { Series: "S" }).document,
    });
    const settled = writing.then(
      () => "resolved",
      () => "rejected",
    );
    let raced = false;
    while (!raced) {
      const names = await readdir(ws.dir);
      if (names.some((n) => n.startsWith(".comicinfo-staging-"))) {
        await writeFile(destination, "someone else's file", { flag: "wx" });
        raced = true;
      } else if (
        (await Promise.race([settled, Promise.resolve("pending")])) !==
        "pending"
      ) {
        break;
      }
    }
    assert.ok(
      raced,
      "the staging directory was observed before the write finished",
    );
    await assert.rejects(writing, /appeared during the write/);
    assert.equal(
      (await readFile(destination)).toString(),
      "someone else's file",
    );
    assert.deepEqual(
      (await readdir(ws.dir)).sort(),
      ["out.cbz", "source.cbz"],
      "staging is removed",
    );
  } finally {
    await ws.cleanup();
  }
});

test("the writer refuses to lose source ComicInfo items silently, even for a document built without merging", async () => {
  const ws = await tempWorkspace();
  try {
    const source = await ws.write(
      "source.cbz",
      buildZip([
        ...pages(2),
        comicInfo(
          "<ComicInfo><Series>S</Series><Tags>action</Tags><Year>soon</Year></ComicInfo>",
        ),
      ]),
    );
    const original = await readFile(source);
    // A replacement document built directly: it has no unknown or invalid items of its own.
    const replacement = { fields: { Series: "S2" }, unknown: [], invalid: [] };
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: source,
        destinationPath: ws.path("refused.cbz"),
        document: replacement,
      }),
      /source ComicInfo\.xml holds items .*\(Tags, Year\).*dropUnrepresentable/,
    );
    await assert.rejects(stat(ws.path("refused.cbz")));
    const result = await writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: ws.path("out.cbz"),
      document: replacement,
      dropUnrepresentable: true,
    });
    assert.deepEqual(
      result.dropped.map((d) => d.path),
      ["Tags", "Year"],
    );
    const written = (await inspectCbz(result.destinationPath)).comicInfo
      .document!;
    assert.deepEqual(written.fields, { Series: "S2" });
    assert.deepEqual(written.unknown, []);
    assert.deepEqual(await readFile(source), original, "the source keeps them");

    // A merged document carries the same items: each is reported once.
    const merged = mergeComicInfo(
      (await inspectCbz(source)).comicInfo.document!,
      { Number: "1" },
    ).document;
    const mergedResult = await writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: ws.path("merged.cbz"),
      document: merged,
      dropUnrepresentable: true,
    });
    assert.deepEqual(
      mergedResult.dropped.map((d) => d.path),
      ["Tags", "Year"],
    );

    // An unreadable source ComicInfo.xml is replaced as a whole: that too must be explicit.
    const unreadable = await ws.write(
      "unreadable.cbz",
      buildZip([...pages(2), comicInfo("<ComicInfo><Series>")]),
    );
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: unreadable,
        destinationPath: ws.path("unreadable-refused.cbz"),
        document: replacement,
      }),
      /source ComicInfo\.xml holds items .*\(ComicInfo\.xml\)/,
    );
    const replaced = await writeCbzWithComicInfo({
      sourcePath: unreadable,
      destinationPath: ws.path("unreadable-out.cbz"),
      document: replacement,
      dropUnrepresentable: true,
    });
    assert.deepEqual(
      replaced.dropped.map((d) => d.path),
      ["ComicInfo.xml"],
    );
  } finally {
    await ws.cleanup();
  }
});

test("unknown fields in existing XML are never dropped silently; an explicit drop is reported", async () => {
  const ws = await tempWorkspace();
  try {
    const source = await ws.write(
      "source.cbz",
      buildZip([
        ...pages(2),
        comicInfo(
          "<ComicInfo><Series>S</Series><Tags>action</Tags><GTIN>9780000000000</GTIN></ComicInfo>",
        ),
      ]),
    );
    const existing = (await inspectCbz(source)).comicInfo.document!;
    const { document } = mergeComicInfo(existing, { Number: "2" });
    await assert.rejects(
      writeCbzWithComicInfo({
        sourcePath: source,
        destinationPath: ws.path("refused.cbz"),
        document,
      }),
      /cannot represent \(Tags, GTIN\)/,
    );
    await assert.rejects(stat(ws.path("refused.cbz")));
    const result = await writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: ws.path("out.cbz"),
      document,
      dropUnrepresentable: true,
    });
    assert.deepEqual(
      result.dropped.map((d) => d.path),
      ["Tags", "GTIN"],
    );
    const after = await inspectCbz(result.destinationPath);
    assert.deepEqual(after.comicInfo.document?.fields, {
      Series: "S",
      Number: "2",
    });
    assert.match(
      (await rawEntries(source)).find((e) => e.name === "ComicInfo.xml")!.name,
      /ComicInfo/,
      "the original keeps its XML",
    );
    const original = await inspectCbz(source);
    assert.deepEqual(
      original.comicInfo.document?.unknown.map((u) => u.path),
      ["Tags", "GTIN"],
    );
  } finally {
    await ws.cleanup();
  }
});

test("a large archive round-trips with every page intact; forced ZIP64 output is read back", async () => {
  const ws = await tempWorkspace();
  try {
    // 48 incompressible pages of 1.5 MiB (72 MiB): larger than any buffer the reader or writer holds at once.
    const big: FixtureEntry[] = Array.from({ length: 48 }, (_, i) => ({
      name: `${String(i + 1).padStart(3, "0")}.jpg`,
      data: Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        randomBytes(1.5 * 1024 * 1024),
      ]),
      method: i % 2 ? 8 : 0,
    }));
    const source = await ws.write("large.cbz", buildZip(big));
    const sourceHash = sha256(await readFile(source));
    const before = await inspectCbz(source);
    assert.equal(before.valid, true, JSON.stringify(before.problems));
    for (const forceZip64 of [false, true]) {
      const destination = ws.path(`large-out-${forceZip64}.cbz`);
      const result = await writeCbzWithComicInfo({
        sourcePath: source,
        destinationPath: destination,
        document: mergeComicInfo(emptyDocument(), {
          Series: "Large",
          PageCount: 48,
        }).document,
        forceZip64,
      });
      const a = await rawEntries(source);
      const b = await rawEntries(destination);
      assert.deepEqual(
        b.slice(0, 48),
        a,
        `forceZip64=${forceZip64}: all 48 pages byte-identical and in order`,
      );
      const after = await inspectCbz(destination);
      assert.equal(after.valid, true, JSON.stringify(after.problems));
      assert.deepEqual(after.pages, before.pages);
      assert.equal(after.comicInfo.document?.fields.PageCount, 48);
      const handle = await open(destination, "r");
      try {
        assert.equal((await readZipDirectory(handle)).zip64, forceZip64);
      } finally {
        await handle.close();
      }
      assert.equal(result.copiedEntries, 48);
    }
    assert.equal(
      sha256(await readFile(source)),
      sourceHash,
      "the large source is unchanged",
    );
  } finally {
    await ws.cleanup();
  }
});

test("the written ComicInfo.xml parses back to the exact document", async () => {
  const ws = await tempWorkspace();
  try {
    const source = await ws.write(
      "s.cbz",
      buildZip([
        ...pages(2),
        comicInfo(
          '<ComicInfo><Pages><Page Image="0" Type="FrontCover"/><Page Image="1"/></Pages></ComicInfo>',
        ),
      ]),
    );
    const existing = (await inspectCbz(source)).comicInfo.document!;
    const { document } = mergeComicInfo(existing, {
      Series: "S",
      Summary: 'Quotes " & <tags>\nsecond line',
      CommunityRating: "4.5",
    });
    const result = await writeCbzWithComicInfo({
      sourcePath: source,
      destinationPath: ws.path("o.cbz"),
      document,
    });
    const after = await inspectCbz(result.destinationPath);
    assert.deepEqual(after.comicInfo.document, document);
    await writeFile(ws.path("noop"), "");
    assert.equal(parseComicInfo(Buffer.from("<ComicInfo/>")).status, "parsed");
  } finally {
    await ws.cleanup();
  }
});
