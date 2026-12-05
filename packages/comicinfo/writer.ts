import { createHash } from "node:crypto";
import { lstat, open, realpath, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import {
  parseComicInfo,
  serializeComicInfo,
  withoutUnrepresentable,
  type ComicInfoDocument,
  type InvalidValue,
  type UnknownItem,
} from "./comicinfo.ts";
import { findComicInfoEntry, inspectCbz, inspectHandle } from "./inspect.ts";
import {
  DEFAULT_ZIP_LIMITS,
  localHeaderProblems,
  openArchive,
  parseExtraFields,
  rawEntryData,
  readZipDirectory,
  type ZipEntry,
  type ZipLimits,
} from "./zip.ts";

export interface WriteOptions {
  sourcePath: string;
  /** A new file: it must not exist, and its directory must. The source is never modified. */
  destinationPath: string;
  document: ComicInfoDocument;
  /**
   * The pinned schema cannot represent unknown elements or invalid values. By default the write is refused when the
   * document carries any; with `true` they are dropped and listed in the result. The original archive keeps them.
   */
  dropUnrepresentable?: boolean;
  limits?: Partial<ZipLimits>;
  /** Write ZIP64 records even when not needed (exercises the ZIP64 path in tests). */
  forceZip64?: boolean;
  /**
   * Must be true to write Manga=YesAndRightToLeft when the source's ComicInfo.xml does not already say so: only a
   * confirmed right-to-left manga gets it, whether or not the document came from `mergeComicInfo`.
   */
  confirmedRightToLeft?: boolean;
}

export interface WriteResult {
  destinationPath: string;
  sha256: string;
  size: number;
  /** Whether an existing root ComicInfo.xml was replaced (false: one was appended). */
  replacedComicInfo: boolean;
  /** Entries copied with their compressed bytes unchanged. */
  copiedEntries: number;
  dropped: (UnknownItem | InvalidValue)[];
}

export class CbzWriteError extends Error {}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const MAX32 = 0xffffffff;

function withoutZip64Extra(extra: Uint8Array | undefined): Buffer {
  const records = parseExtraFields(extra ?? new Uint8Array());
  // Inspection rejects malformed extra fields; this guards against dropping one silently if that ever changes.
  if (!records)
    throw new CbzWriteError("a source entry has a malformed extra field");
  return Buffer.concat(
    records
      .filter((r) => r.id !== 0x0001)
      .map((r) => {
        const head = Buffer.alloc(4);
        head.writeUInt16LE(r.id, 0);
        head.writeUInt16LE(r.data.length, 2);
        return Buffer.concat([head, r.data]);
      }),
  );
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time:
      (date.getHours() << 11) |
      (date.getMinutes() << 5) |
      Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

interface PlannedEntry {
  source?: ZipEntry; // copied raw from the source archive
  rawName: Buffer;
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  internalAttributes: number;
  externalAttributes: number;
  localExtra: Buffer;
  centralExtra: Buffer;
  comment: Buffer;
  data?: Buffer; // new entry data (ComicInfo.xml)
  offset?: number;
}

class Output {
  position = 0;
  private readonly hash = createHash("sha256");
  constructor(private readonly handle: FileHandle) {}
  async write(buffer: Uint8Array) {
    let done = 0;
    while (done < buffer.length) {
      const { bytesWritten } = await this.handle.write(
        buffer,
        done,
        buffer.length - done,
        this.position + done,
      );
      done += bytesWritten;
    }
    this.hash.update(buffer);
    this.position += buffer.length;
  }
  digest() {
    return this.hash.digest("hex");
  }
}

function zip64Extra(values: number[]): Buffer {
  const record = Buffer.alloc(4 + values.length * 8);
  record.writeUInt16LE(0x0001, 0);
  record.writeUInt16LE(values.length * 8, 2);
  values.forEach((v, i) => record.writeBigUInt64LE(BigInt(v), 4 + i * 8));
  return record;
}

/**
 * Writes a new CBZ at `destinationPath` holding every entry of `sourcePath` with its compressed bytes, names, order,
 * timestamps and attributes unchanged, plus the given ComicInfo.xml: it replaces the root ComicInfo.xml in place in the
 * entry order, or is appended when the source has none. The source must inspect as valid with its contents verified.
 * The output is created exclusively, synced, and re-read: its page entries must match the source byte for byte and
 * its ComicInfo.xml must equal the written document. On any failure the partial output is removed and nothing else
 * is touched.
 */
export async function writeCbzWithComicInfo(
  options: WriteOptions,
): Promise<WriteResult> {
  const limits: ZipLimits = { ...DEFAULT_ZIP_LIMITS, ...options.limits };
  const sourcePath = await realpath(options.sourcePath);
  const destinationPath = resolve(options.destinationPath);
  const destinationDirectory = await realpath(dirname(destinationPath));
  if (resolve(destinationDirectory, basename(destinationPath)) === sourcePath) {
    throw new CbzWriteError(
      "the destination is the source archive; archives are never edited in place",
    );
  }
  const existing = await lstat(destinationPath).catch(() => undefined);
  if (existing)
    throw new CbzWriteError(
      "the destination already exists; it is never overwritten",
    );

  // Serialize first: an unrepresentable document fails before any file is created.
  let document = options.document;
  let dropped: (UnknownItem | InvalidValue)[] = [];
  if (document.unknown.length > 0 || document.invalid.length > 0) {
    if (!options.dropUnrepresentable) {
      throw new CbzWriteError(
        `the document holds items ComicInfo v2.0 cannot represent (${[...document.unknown, ...document.invalid].map((i) => i.path).join(", ")}); pass dropUnrepresentable to drop them explicitly`,
      );
    }
    ({ document, dropped } = withoutUnrepresentable(document));
  }
  const xml = serializeComicInfo(document);

  // One handle for inspection and copy: replacing the source path afterwards cannot swap in uninspected bytes, and a
  // change to the opened file itself is caught by comparing its size and modification time.
  const source = await openArchive(sourcePath);
  let output: FileHandle | undefined;
  // Identity of the file this call created. Cleanup removes the destination only while it is still that file, so a
  // file moved into its place (or a retargeted parent link) is never deleted.
  let created: FileIdentity | "unknown" | undefined;
  let result: WriteResult;
  try {
    const sourceStat = await source.stat({ bigint: true });
    const before = await inspectHandle(source, sourcePath, {
      limits,
      verifyContents: true,
    });
    if (!before.valid || !before.contentsVerified) {
      const errors = before.problems
        .filter((p) => p.severity === "error")
        .map((p) => `${p.entry ?? "archive"}: ${p.message}`);
      throw new CbzWriteError(
        `the source archive is not safe to copy: ${errors.join("; ")}`,
      );
    }
    if (
      document.fields.Manga === "YesAndRightToLeft" &&
      before.comicInfo.document?.fields.Manga !== "YesAndRightToLeft" &&
      options.confirmedRightToLeft !== true
    ) {
      throw new CbzWriteError(
        "Manga=YesAndRightToLeft is written only for a confirmed right-to-left manga (confirmedRightToLeft)",
      );
    }
    const directory = await readZipDirectory(source, limits);
    const headerProblems = await localHeaderProblems(source, directory);
    if (headerProblems.some((p) => p.severity === "error"))
      throw new CbzWriteError(
        "the source archive changed while it was being read",
      );
    const comicInfoEntry = findComicInfoEntry(directory.entries);

    const now = dosDateTime(new Date());
    const compressed = deflateRawSync(xml, { level: 9 });
    const newEntry: PlannedEntry = {
      rawName: Buffer.from(
        comicInfoEntry ? comicInfoEntry.rawName : Buffer.from("ComicInfo.xml"),
      ),
      versionMadeBy: comicInfoEntry?.versionMadeBy ?? 20,
      versionNeeded: 20,
      flags: comicInfoEntry ? comicInfoEntry.flags & FLAG_UTF8 : 0,
      method: 8,
      dosTime: now.time,
      dosDate: now.date,
      crc32: crc32(xml) >>> 0,
      compressedSize: compressed.length,
      uncompressedSize: xml.length,
      internalAttributes: 1, // text file
      externalAttributes: comicInfoEntry?.externalAttributes ?? 0,
      localExtra: Buffer.alloc(0),
      centralExtra: Buffer.alloc(0),
      comment: Buffer.alloc(0),
      data: compressed,
    };
    const planned: PlannedEntry[] = directory.entries.map((entry) =>
      entry === comicInfoEntry
        ? newEntry
        : {
            source: entry,
            rawName: Buffer.from(entry.rawName),
            versionMadeBy: entry.versionMadeBy,
            versionNeeded: entry.versionNeeded,
            flags: entry.flags & ~FLAG_DATA_DESCRIPTOR,
            method: entry.method,
            dosTime: entry.dosTime,
            dosDate: entry.dosDate,
            crc32: entry.crc32,
            compressedSize: entry.compressedSize,
            uncompressedSize: entry.uncompressedSize,
            internalAttributes: entry.internalAttributes,
            externalAttributes: entry.externalAttributes,
            localExtra: withoutZip64Extra(entry.localExtra),
            centralExtra: withoutZip64Extra(entry.centralExtra),
            comment: Buffer.from(entry.comment),
          },
    );
    if (!comicInfoEntry) planned.push(newEntry);

    output = await open(destinationPath, "wx");
    created = "unknown";
    created = identityOf(await output.stat({ bigint: true }));
    const out = new Output(output);
    const force = options.forceZip64 === true;
    for (const entry of planned) {
      entry.offset = out.position;
      const sizes64 =
        force ||
        entry.compressedSize >= MAX32 ||
        entry.uncompressedSize >= MAX32;
      const header = Buffer.alloc(30);
      header.writeUInt32LE(SIG_LOCAL, 0);
      header.writeUInt16LE(
        sizes64 ? Math.max(entry.versionNeeded, 45) : entry.versionNeeded,
        4,
      );
      header.writeUInt16LE(entry.flags, 6);
      header.writeUInt16LE(entry.method, 8);
      header.writeUInt16LE(entry.dosTime, 10);
      header.writeUInt16LE(entry.dosDate, 12);
      header.writeUInt32LE(entry.crc32, 14);
      header.writeUInt32LE(sizes64 ? MAX32 : entry.compressedSize, 18);
      header.writeUInt32LE(sizes64 ? MAX32 : entry.uncompressedSize, 22);
      const extra = sizes64
        ? Buffer.concat([
            zip64Extra([entry.uncompressedSize, entry.compressedSize]),
            entry.localExtra,
          ])
        : entry.localExtra;
      header.writeUInt16LE(entry.rawName.length, 26);
      header.writeUInt16LE(extra.length, 28);
      await out.write(Buffer.concat([header, entry.rawName, extra]));
      if (entry.data) await out.write(entry.data);
      else
        for await (const chunk of rawEntryData(source, entry.source!))
          await out.write(chunk);
    }

    const directoryOffset = out.position;
    for (const entry of planned) {
      const values: number[] = [];
      const bigUncompressed = force || entry.uncompressedSize >= MAX32;
      const bigCompressed = force || entry.compressedSize >= MAX32;
      const bigOffset = force || entry.offset! >= MAX32;
      if (bigUncompressed) values.push(entry.uncompressedSize);
      if (bigCompressed) values.push(entry.compressedSize);
      if (bigOffset) values.push(entry.offset!);
      const extra =
        values.length > 0
          ? Buffer.concat([zip64Extra(values), entry.centralExtra])
          : entry.centralExtra;
      const header = Buffer.alloc(46);
      header.writeUInt32LE(SIG_CENTRAL, 0);
      header.writeUInt16LE(entry.versionMadeBy, 4);
      header.writeUInt16LE(
        values.length > 0
          ? Math.max(entry.versionNeeded, 45)
          : entry.versionNeeded,
        6,
      );
      header.writeUInt16LE(entry.flags, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.dosTime, 12);
      header.writeUInt16LE(entry.dosDate, 14);
      header.writeUInt32LE(entry.crc32, 16);
      header.writeUInt32LE(bigCompressed ? MAX32 : entry.compressedSize, 20);
      header.writeUInt32LE(
        bigUncompressed ? MAX32 : entry.uncompressedSize,
        24,
      );
      header.writeUInt16LE(entry.rawName.length, 28);
      header.writeUInt16LE(extra.length, 30);
      header.writeUInt16LE(entry.comment.length, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(entry.internalAttributes, 36);
      header.writeUInt32LE(entry.externalAttributes, 38);
      header.writeUInt32LE(bigOffset ? MAX32 : entry.offset!, 42);
      await out.write(
        Buffer.concat([header, entry.rawName, extra, entry.comment]),
      );
    }
    const directorySize = out.position - directoryOffset;
    const zip64 =
      force ||
      planned.length >= 0xffff ||
      directoryOffset >= MAX32 ||
      directorySize >= MAX32;
    if (zip64) {
      const recordOffset = out.position;
      const record = Buffer.alloc(56);
      record.writeUInt32LE(SIG_ZIP64_EOCD, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(planned.length), 24);
      record.writeBigUInt64LE(BigInt(planned.length), 32);
      record.writeBigUInt64LE(BigInt(directorySize), 40);
      record.writeBigUInt64LE(BigInt(directoryOffset), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(SIG_ZIP64_LOCATOR, 0);
      locator.writeBigUInt64LE(BigInt(recordOffset), 8);
      locator.writeUInt32LE(1, 16);
      await out.write(Buffer.concat([record, locator]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(SIG_EOCD, 0);
    end.writeUInt16LE(zip64 ? 0xffff : planned.length, 8);
    end.writeUInt16LE(zip64 ? 0xffff : planned.length, 10);
    end.writeUInt32LE(zip64 ? MAX32 : directorySize, 12);
    end.writeUInt32LE(zip64 ? MAX32 : directoryOffset, 16);
    end.writeUInt16LE(directory.comment.length, 20);
    await out.write(Buffer.concat([end, directory.comment]));
    await output.sync();
    await output.close();
    output = undefined;

    const after = await source.stat({ bigint: true });
    if (after.size !== sourceStat.size || after.mtimeNs !== sourceStat.mtimeNs)
      throw new CbzWriteError("the source archive changed during the write");
    await assertStillCreated(destinationPath, created);
    await verifyOutput(
      source,
      directory.entries,
      comicInfoEntry,
      destinationPath,
      xml,
      limits,
    );
    await assertStillCreated(destinationPath, created);
    result = {
      destinationPath,
      sha256: out.digest(),
      size: out.position,
      replacedComicInfo: comicInfoEntry !== undefined,
      copiedEntries: planned.length - 1,
      dropped,
    };
  } catch (error) {
    await output?.close().catch(() => {});
    if (
      created === "unknown" ||
      (created && (await isFile(destinationPath, created)))
    )
      await rm(destinationPath, { force: true });
    throw error;
  } finally {
    await source.close();
  }
  return result;
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

const identityOf = (s: { dev: bigint; ino: bigint }): FileIdentity => ({
  dev: s.dev,
  ino: s.ino,
});

/** Whether `path` is still the file with this identity (not followed through a final symbolic link). */
async function isFile(path: string, identity: FileIdentity): Promise<boolean> {
  const current = await lstat(path, { bigint: true }).catch(() => undefined);
  return (
    current !== undefined &&
    current.isFile() &&
    current.dev === identity.dev &&
    current.ino === identity.ino
  );
}

async function assertStillCreated(path: string, identity: FileIdentity) {
  if (!(await isFile(path, identity)))
    throw new CbzWriteError(
      "the destination was moved or replaced during the write; it is left untouched",
    );
}

async function sha256OfRaw(
  handle: FileHandle,
  entry: ZipEntry,
): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of rawEntryData(handle, entry)) hash.update(chunk);
  return hash.digest("hex");
}

/** Re-reads the written archive and compares it with the source entry by entry. */
async function verifyOutput(
  source: FileHandle,
  sourceEntries: ZipEntry[],
  replaced: ZipEntry | undefined,
  destinationPath: string,
  xml: Uint8Array,
  limits: ZipLimits,
) {
  const inspection = await inspectCbz(destinationPath, {
    limits,
    verifyContents: true,
  });
  if (!inspection.valid || !inspection.contentsVerified) {
    throw new CbzWriteError(
      `the written archive does not validate: ${inspection.problems.map((p) => p.message).join("; ")}`,
    );
  }
  const handle = await openArchive(destinationPath);
  try {
    const directory = await readZipDirectory(handle, limits);
    await localHeaderProblems(handle, directory);
    const expected = replaced ? sourceEntries.length : sourceEntries.length + 1;
    if (directory.entries.length !== expected)
      throw new CbzWriteError(
        "the written archive has a different number of entries",
      );
    for (let i = 0; i < sourceEntries.length; i++) {
      const a = sourceEntries[i];
      const b = directory.entries[i];
      if (!Buffer.from(a.rawName).equals(Buffer.from(b.rawName)))
        throw new CbzWriteError(`entry ${i + 1} changed name or position`);
      if (a === replaced) continue;
      if (
        a.crc32 !== b.crc32 ||
        a.uncompressedSize !== b.uncompressedSize ||
        a.compressedSize !== b.compressedSize ||
        a.method !== b.method
      ) {
        throw new CbzWriteError(`entry '${a.name}' differs from the source`);
      }
      if ((await sha256OfRaw(source, a)) !== (await sha256OfRaw(handle, b)))
        throw new CbzWriteError(
          `entry '${a.name}' bytes differ from the source`,
        );
    }
    const written = findComicInfoEntry(directory.entries);
    if (
      !written ||
      written.crc32 !== crc32(xml) >>> 0 ||
      written.uncompressedSize !== xml.length
    ) {
      throw new CbzWriteError(
        "the written ComicInfo.xml differs from the document",
      );
    }
    if (
      inspection.comicInfo.status !== "parsed" ||
      parseComicInfo(xml).status !== "parsed"
    )
      throw new CbzWriteError("the written ComicInfo.xml does not parse");
  } finally {
    await handle.close();
  }
}
