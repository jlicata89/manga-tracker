// Test-only builder for synthetic CBZ fixtures. It writes ZIP archives byte by byte so tests can produce both valid
// archives and deliberately malformed ones. Pages are tiny generated PNGs: no copyrighted content.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";

export interface FixtureEntry {
  name: string;
  data: Uint8Array;
  /** 0 stored, 8 deflate (default deflate for text, stored for PNG pages is fine either way). */
  method?: number;
  /** Raw name bytes, overriding `name` (e.g. invalid UTF-8). */
  rawName?: Uint8Array;
  /** Name written in the local header instead of the central name. */
  localName?: string;
  utf8?: boolean;
  extraFlags?: number;
  /** Overrides of the values written in the central directory (and local header unless `localOnly`). */
  crc?: number;
  compressedData?: Uint8Array;
  declaredUncompressedSize?: number;
  versionMadeBy?: number;
  externalAttributes?: number;
  centralExtra?: Uint8Array;
  dataDescriptor?: boolean;
  /** Point this entry's central record at the local header of the entry with this index (overlap). */
  shareLocalHeaderWith?: number;
  /** Local header extra field, replacing the ZIP64 record the builder would write there. */
  localExtra?: Uint8Array;
  /** With `zip64`: false writes this entry's local header without a ZIP64 record (32-bit sizes and descriptor). */
  localZip64?: boolean;
  /** CRC-32 written in the data descriptor instead of the real one. */
  descriptorCrc?: number;
  /** Bits toggled in the central directory flags only. */
  centralFlagsXor?: number;
  /** With `zip64`: mark the start disk as 0xffff and store this disk number (or none) in the ZIP64 record. */
  zip64Disk?: number | "missing";
}

export interface BuildOptions {
  comment?: Uint8Array;
  prepend?: Uint8Array;
  append?: Uint8Array;
  zip64?: boolean;
  /** Cut this many bytes off the end of the central directory (keeping the end record). */
  truncateCentralDirectoryBy?: number;
  /** Declare this many entries in the end record instead of the real count. */
  declaredEntryCount?: number;
}

export function buildZip(
  entries: FixtureEntry[],
  options: BuildOptions = {},
): Buffer {
  const parts: Buffer[] = [];
  let position = 0;
  const push = (b: Uint8Array) => {
    parts.push(Buffer.from(b));
    position += b.length;
  };
  if (options.prepend) push(options.prepend);
  const locals: {
    offset: number;
    nameBytes: Buffer;
    crc: number;
    csize: number;
    usize: number;
    flags: number;
    method: number;
    compressed: Buffer;
  }[] = [];
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const compressed = Buffer.from(
      entry.compressedData ??
        (method === 8 ? deflateRawSync(entry.data) : entry.data),
    );
    const nameBytes = Buffer.from(
      entry.rawName ??
        Buffer.from(entry.name, entry.utf8 === false ? "latin1" : "utf8"),
    );
    const flags =
      (entry.utf8 === false ? 0 : 0x0800) |
      (entry.extraFlags ?? 0) |
      (entry.dataDescriptor ? 0x0008 : 0);
    const crc = entry.crc ?? crc32(entry.data) >>> 0;
    const usize = entry.declaredUncompressedSize ?? entry.data.length;
    const offset = position;
    if (entry.shareLocalHeaderWith !== undefined) {
      locals.push({ ...locals[entry.shareLocalHeaderWith], nameBytes });
      continue;
    }
    const localName =
      entry.localName !== undefined
        ? Buffer.from(entry.localName, "utf8")
        : nameBytes;
    const localZip64 = options.zip64 === true && entry.localZip64 !== false;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(localZip64 ? 45 : 20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0x5a21, 12);
    let zip64Local = localZip64 ? Buffer.alloc(20) : Buffer.alloc(0);
    if (localZip64) {
      zip64Local.writeUInt16LE(1, 0);
      zip64Local.writeUInt16LE(16, 2);
      zip64Local.writeBigUInt64LE(BigInt(usize), 4);
      zip64Local.writeBigUInt64LE(BigInt(compressed.length), 12);
    }
    if (entry.localExtra) zip64Local = Buffer.from(entry.localExtra);
    if (!entry.dataDescriptor) {
      header.writeUInt32LE(crc, 14);
      header.writeUInt32LE(localZip64 ? 0xffffffff : compressed.length, 18);
      header.writeUInt32LE(localZip64 ? 0xffffffff : usize, 22);
    }
    header.writeUInt16LE(localName.length, 26);
    header.writeUInt16LE(zip64Local.length, 28);
    push(Buffer.concat([header, localName, zip64Local]));
    push(compressed);
    if (entry.dataDescriptor) {
      // 64-bit sizes when the local header has a ZIP64 record (APPNOTE 4.3.9.2).
      const descriptor = Buffer.alloc(localZip64 ? 24 : 16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(entry.descriptorCrc ?? crc, 4);
      if (localZip64) {
        descriptor.writeBigUInt64LE(BigInt(compressed.length), 8);
        descriptor.writeBigUInt64LE(BigInt(usize), 16);
      } else {
        descriptor.writeUInt32LE(compressed.length, 8);
        descriptor.writeUInt32LE(usize, 12);
      }
      push(descriptor);
    }
    locals.push({
      offset,
      nameBytes,
      crc,
      csize: compressed.length,
      usize,
      flags,
      method,
      compressed,
    });
  }
  const directoryOffset = position;
  const central: Buffer[] = [];
  entries.forEach((entry, i) => {
    const local = locals[i];
    const disk = options.zip64 ? entry.zip64Disk : undefined;
    const zip64 = options.zip64
      ? Buffer.alloc(typeof disk === "number" ? 32 : 28)
      : Buffer.alloc(0);
    if (options.zip64) {
      zip64.writeUInt16LE(1, 0);
      zip64.writeUInt16LE(zip64.length - 4, 2);
      zip64.writeBigUInt64LE(BigInt(local.usize), 4);
      zip64.writeBigUInt64LE(BigInt(local.csize), 12);
      zip64.writeBigUInt64LE(BigInt(local.offset), 20);
      if (typeof disk === "number") zip64.writeUInt32LE(disk, 28);
    }
    const extra = Buffer.concat([zip64, Buffer.from(entry.centralExtra ?? [])]);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    header.writeUInt16LE(options.zip64 ? 45 : 20, 6);
    header.writeUInt16LE(local.flags ^ (entry.centralFlagsXor ?? 0), 8);
    header.writeUInt16LE(local.method, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt16LE(0x5a21, 14);
    header.writeUInt32LE(local.crc, 16);
    header.writeUInt32LE(options.zip64 ? 0xffffffff : local.csize, 20);
    header.writeUInt32LE(options.zip64 ? 0xffffffff : local.usize, 24);
    header.writeUInt16LE(local.nameBytes.length, 28);
    header.writeUInt16LE(extra.length, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(disk === undefined ? 0 : 0xffff, 34);
    header.writeUInt32LE(entry.externalAttributes ?? 0, 38);
    header.writeUInt32LE(options.zip64 ? 0xffffffff : local.offset, 42);
    central.push(Buffer.concat([header, local.nameBytes, extra]));
  });
  let directory = Buffer.concat(central);
  const directorySize = directory.length;
  if (options.truncateCentralDirectoryBy)
    directory = directory.subarray(
      0,
      directory.length - options.truncateCentralDirectoryBy,
    );
  push(directory);
  const count = options.declaredEntryCount ?? entries.length;
  if (options.zip64) {
    const recordOffset = position;
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(count), 24);
    record.writeBigUInt64LE(BigInt(count), 32);
    record.writeBigUInt64LE(BigInt(directorySize), 40);
    record.writeBigUInt64LE(BigInt(directoryOffset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(recordOffset), 8);
    locator.writeUInt32LE(1, 16);
    push(Buffer.concat([record, locator]));
  }
  const comment = Buffer.from(options.comment ?? []);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.zip64 ? 0xffff : count, 8);
  end.writeUInt16LE(options.zip64 ? 0xffff : count, 10);
  end.writeUInt32LE(options.zip64 ? 0xffffffff : directorySize, 12);
  end.writeUInt32LE(options.zip64 ? 0xffffffff : directoryOffset, 16);
  end.writeUInt16LE(comment.length, 20);
  push(Buffer.concat([end, comment]));
  if (options.append) push(options.append);
  return Buffer.concat(parts);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** A small valid grayscale PNG whose pixels depend on `seed`, so every page has distinct bytes. */
export function makePng(seed: number, width = 8, height = 8): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(0);
    for (let x = 0; x < width; x++)
      rows.push((seed * 31 + x * 7 + y * 13) & 0xff);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.from(rows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export const pages = (count: number, prefix = "", extension = ".png") =>
  Array.from({ length: count }, (_, i): FixtureEntry => ({
    name: `${prefix}${String(i + 1).padStart(3, "0")}${extension}`,
    data: makePng(i + 1),
  }));

export const comicInfo = (xml: string): FixtureEntry => ({
  name: "ComicInfo.xml",
  data: Buffer.from(xml, "utf8"),
});

/** A fresh directory under the OS temp folder, removed by `cleanup`. Tests never touch any other path. */
export async function tempWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), "mt-comicinfo-"));
  return {
    dir,
    path: (name: string) => join(dir, name),
    write: async (name: string, bytes: Uint8Array) => {
      const path = join(dir, name);
      await writeFile(path, bytes);
      return path;
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
