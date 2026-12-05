import { open, type FileHandle } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";

// A read-only ZIP reader for untrusted archives. It never extracts to the filesystem: entry data is streamed from the
// archive into memory consumers. Every structural inconsistency is reported as a problem rather than trusted.

export interface ZipLimits {
  /** Most entries an archive may declare. */
  maxEntries: number;
  /** Largest central directory accepted. */
  maxCentralDirectoryBytes: number;
  /** Largest uncompressed size of one entry. */
  maxEntryUncompressedBytes: number;
  /** Largest uncompressed size of all entries together. */
  maxTotalUncompressedBytes: number;
  /** Largest uncompressed/compressed ratio of an entry larger than `ratioFloorBytes`. */
  maxCompressionRatio: number;
  /** Entries smaller than this skip the ratio check (tiny files compress extremely well and are harmless). */
  ratioFloorBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = Object.freeze({
  maxEntries: 10_000,
  maxCentralDirectoryBytes: 16 * 1024 * 1024,
  maxEntryUncompressedBytes: 512 * 1024 * 1024,
  maxTotalUncompressedBytes: 8 * 1024 * 1024 * 1024,
  maxCompressionRatio: 100,
  ratioFloorBytes: 1024 * 1024,
});

export type ProblemCode =
  | "not-a-zip"
  | "multi-disk"
  | "truncated-central-directory"
  | "inconsistent-directory"
  | "unexpected-data"
  | "too-many-entries"
  | "central-directory-too-large"
  | "invalid-entry-name"
  | "unsafe-path"
  | "duplicate-entry"
  | "ambiguous-name"
  | "encrypted"
  | "unsupported-compression"
  | "symlink"
  | "local-header-mismatch"
  | "overlapping-entries"
  | "entry-too-large"
  | "archive-too-large"
  | "compression-ratio"
  | "size-mismatch"
  | "crc-mismatch"
  | "corrupt-data"
  | "no-pages"
  | "page-not-image"
  | "comicinfo-invalid"
  | "comicinfo-unsafe"
  | "comicinfo-not-at-root"
  | "comicinfo-name-case"
  | "comicinfo-page-reference"
  | "ignored-entry"
  | "backslash-separator"
  | "invalid-extra-field";

export interface ArchiveProblem {
  code: ProblemCode;
  severity: "error" | "warning";
  message: string;
  entry?: string;
}

export interface ZipEntry {
  /** Decoded name (UTF-8 when flagged, otherwise IBM code page 437). */
  name: string;
  rawName: Uint8Array;
  isDirectory: boolean;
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
  localHeaderOffset: number;
  centralExtra: Uint8Array;
  comment: Uint8Array;
  /** Filled in by the local header check. */
  localExtra?: Uint8Array;
  dataOffset?: number;
}

export interface ZipDirectory {
  fileSize: number;
  entries: ZipEntry[];
  comment: Uint8Array;
  zip64: boolean;
  centralDirectoryOffset: number;
  centralDirectorySize: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8 = 0x0800;
const FLAG_MASKED_HEADERS = 0x2000;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const METHOD_AES = 99;

// IBM code page 437, bytes 0x80..0xFF (the default ZIP name encoding when the UTF-8 flag is not set).
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

function decodeCp437(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes)
    s += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  return s;
}

export class ZipStructureError extends Error {
  constructor(
    readonly code: ProblemCode,
    message: string,
  ) {
    super(message);
  }
}

export async function readRange(
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(
      buffer,
      done,
      length - done,
      position + done,
    );
    if (bytesRead === 0)
      throw new ZipStructureError(
        "truncated-central-directory",
        `unexpected end of file at ${position + done}`,
      );
    done += bytesRead;
  }
  return buffer;
}

/** Streams `length` bytes starting at `position`, in chunks of at most 1 MiB. */
export async function* readChunks(
  handle: FileHandle,
  position: number,
  length: number,
): AsyncGenerator<Buffer> {
  const chunk = 1024 * 1024;
  for (let done = 0; done < length;) {
    const size = Math.min(chunk, length - done);
    const buffer = await readRange(handle, position + done, size);
    done += size;
    yield buffer;
  }
}

const u64 = (buffer: Buffer, offset: number) => {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new ZipStructureError(
      "inconsistent-directory",
      "a 64-bit size or offset is out of range",
    );
  return Number(value);
};

/** Splits an extra field into (id, data) records; returns undefined when the records do not fill it exactly. */
export function parseExtraFields(
  extra: Uint8Array,
): { id: number; data: Uint8Array }[] | undefined {
  const records: { id: number; data: Uint8Array }[] = [];
  const view = Buffer.from(extra.buffer, extra.byteOffset, extra.byteLength);
  let offset = 0;
  while (offset + 4 <= view.length) {
    const id = view.readUInt16LE(offset);
    const size = view.readUInt16LE(offset + 2);
    if (offset + 4 + size > view.length) return undefined;
    records.push({ id, data: view.subarray(offset + 4, offset + 4 + size) });
    offset += 4 + size;
  }
  return offset === view.length ? records : undefined;
}

/**
 * Locates and parses the end of central directory record (with ZIP64 support) and the central directory. Throws a
 * ZipStructureError when the archive cannot be read safely at all.
 */
export async function readZipDirectory(
  handle: FileHandle,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Promise<ZipDirectory> {
  const { size: fileSize } = await handle.stat();
  if (fileSize < 22)
    throw new ZipStructureError("not-a-zip", "too small to be a ZIP archive");
  const tailLength = Math.min(fileSize, 22 + 0xffff);
  const tail = await readRange(handle, fileSize - tailLength, tailLength);
  // The record must end exactly at the end of the file: its comment length has to account for every trailing byte.
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (
      tail.readUInt32LE(i) === SIG_EOCD &&
      i + 22 + tail.readUInt16LE(i + 20) === tail.length
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    const anywhere = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (anywhere !== -1)
      throw new ZipStructureError(
        "unexpected-data",
        "data follows the end of central directory record",
      );
    throw new ZipStructureError(
      "not-a-zip",
      "no end of central directory record (not a ZIP archive, or truncated)",
    );
  }
  const eocdPosition = fileSize - tailLength + eocd;
  let disk = tail.readUInt16LE(eocd + 4);
  let directoryDisk = tail.readUInt16LE(eocd + 6);
  let entriesOnDisk = tail.readUInt16LE(eocd + 8);
  let totalEntries = tail.readUInt16LE(eocd + 10);
  let directorySize = tail.readUInt32LE(eocd + 12);
  let directoryOffset = tail.readUInt32LE(eocd + 16);
  const comment = Buffer.from(tail.subarray(eocd + 22));

  let zip64 = false;
  let directoryEnd = eocdPosition;
  if (eocdPosition >= 20) {
    const locator = await readRange(handle, eocdPosition - 20, 20);
    if (locator.readUInt32LE(0) === SIG_ZIP64_LOCATOR) {
      zip64 = true;
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1)
        throw new ZipStructureError("multi-disk", "spans more than one disk");
      const recordOffset = u64(locator, 8);
      if (recordOffset + 56 > eocdPosition - 20)
        throw new ZipStructureError(
          "inconsistent-directory",
          "ZIP64 end of central directory record is out of place",
        );
      const record = await readRange(handle, recordOffset, 56);
      if (record.readUInt32LE(0) !== SIG_ZIP64_EOCD)
        throw new ZipStructureError(
          "inconsistent-directory",
          "no ZIP64 end of central directory record where the locator points",
        );
      if (recordOffset + 12 + u64(record, 4) !== eocdPosition - 20) {
        throw new ZipStructureError(
          "unexpected-data",
          "the ZIP64 end of central directory record is not directly before its locator",
        );
      }
      disk = record.readUInt32LE(16);
      directoryDisk = record.readUInt32LE(20);
      entriesOnDisk = u64(record, 24);
      totalEntries = u64(record, 32);
      directorySize = u64(record, 40);
      directoryOffset = u64(record, 48);
      directoryEnd = recordOffset;
    }
  }
  if (
    !zip64 &&
    (totalEntries === 0xffff ||
      directorySize === 0xffffffff ||
      directoryOffset === 0xffffffff)
  ) {
    throw new ZipStructureError(
      "inconsistent-directory",
      "ZIP64 values without a ZIP64 end of central directory record",
    );
  }
  if (disk !== 0 || directoryDisk !== 0 || entriesOnDisk !== totalEntries)
    throw new ZipStructureError("multi-disk", "spans more than one disk");
  if (totalEntries > limits.maxEntries)
    throw new ZipStructureError(
      "too-many-entries",
      `declares ${totalEntries} entries (limit ${limits.maxEntries})`,
    );
  if (directorySize > limits.maxCentralDirectoryBytes) {
    throw new ZipStructureError(
      "central-directory-too-large",
      `central directory is ${directorySize} bytes (limit ${limits.maxCentralDirectoryBytes})`,
    );
  }
  if (directoryOffset + directorySize > directoryEnd) {
    throw new ZipStructureError(
      "truncated-central-directory",
      "the central directory extends past its end record (truncated or corrupt)",
    );
  }
  if (directoryOffset + directorySize !== directoryEnd) {
    throw new ZipStructureError(
      "unexpected-data",
      "bytes between the central directory and its end record, or data prepended to the archive",
    );
  }

  const directory = await readRange(handle, directoryOffset, directorySize);
  const entries: ZipEntry[] = [];
  let offset = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (
      offset + 46 > directory.length ||
      directory.readUInt32LE(offset) !== SIG_CENTRAL
    ) {
      throw new ZipStructureError(
        "truncated-central-directory",
        `central directory ends after ${i} of ${totalEntries} entries`,
      );
    }
    const nameLength = directory.readUInt16LE(offset + 28);
    const extraLength = directory.readUInt16LE(offset + 30);
    const commentLength = directory.readUInt16LE(offset + 32);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > directory.length)
      throw new ZipStructureError(
        "truncated-central-directory",
        `central directory entry ${i + 1} is truncated`,
      );
    const flags = directory.readUInt16LE(offset + 8);
    const rawName = Buffer.from(
      directory.subarray(offset + 46, offset + 46 + nameLength),
    );
    const centralExtra = Buffer.from(
      directory.subarray(
        offset + 46 + nameLength,
        offset + 46 + nameLength + extraLength,
      ),
    );
    let compressedSize = directory.readUInt32LE(offset + 20);
    let uncompressedSize = directory.readUInt32LE(offset + 24);
    let localHeaderOffset = directory.readUInt32LE(offset + 42);
    const diskStart = directory.readUInt16LE(offset + 34);
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      diskStart === 0xffff
    ) {
      const zip64Extra = parseExtraFields(centralExtra)?.find(
        (r) => r.id === 0x0001,
      );
      if (!zip64Extra)
        throw new ZipStructureError(
          "inconsistent-directory",
          `entry ${i + 1} has ZIP64 sizes without a ZIP64 extra field`,
        );
      const data = Buffer.from(
        zip64Extra.data.buffer,
        zip64Extra.data.byteOffset,
        zip64Extra.data.byteLength,
      );
      let p = 0;
      const next = () => {
        if (p + 8 > data.length)
          throw new ZipStructureError(
            "inconsistent-directory",
            `entry ${i + 1} has a short ZIP64 extra field`,
          );
        const v = u64(data, p);
        p += 8;
        return v;
      };
      if (uncompressedSize === 0xffffffff) uncompressedSize = next();
      if (compressedSize === 0xffffffff) compressedSize = next();
      if (localHeaderOffset === 0xffffffff) localHeaderOffset = next();
      if (diskStart === 0xffff) {
        // The real disk number follows the 64-bit values; a single-disk archive has 0 there.
        if (p + 4 > data.length)
          throw new ZipStructureError(
            "inconsistent-directory",
            `entry ${i + 1} has a short ZIP64 extra field`,
          );
        if (data.readUInt32LE(p) !== 0)
          throw new ZipStructureError(
            "multi-disk",
            `entry ${i + 1} starts on another disk`,
          );
      }
    }
    let name: string;
    if (flags & FLAG_UTF8) {
      try {
        name = new TextDecoder("utf-8", { fatal: true }).decode(rawName);
      } catch {
        throw new ZipStructureError(
          "invalid-entry-name",
          `entry ${i + 1} name is flagged UTF-8 but is not valid UTF-8`,
        );
      }
    } else {
      name = decodeCp437(rawName);
    }
    entries.push({
      name,
      rawName,
      isDirectory: name.endsWith("/") || name.endsWith("\\"),
      versionMadeBy: directory.readUInt16LE(offset + 4),
      versionNeeded: directory.readUInt16LE(offset + 6),
      flags,
      method: directory.readUInt16LE(offset + 10),
      dosTime: directory.readUInt16LE(offset + 12),
      dosDate: directory.readUInt16LE(offset + 14),
      crc32: directory.readUInt32LE(offset + 16),
      compressedSize,
      uncompressedSize,
      internalAttributes: directory.readUInt16LE(offset + 36),
      externalAttributes: directory.readUInt32LE(offset + 38),
      localHeaderOffset,
      centralExtra,
      comment: Buffer.from(
        directory.subarray(offset + 46 + nameLength + extraLength, end),
      ),
    });
    if (diskStart !== 0 && diskStart !== 0xffff)
      throw new ZipStructureError(
        "multi-disk",
        `entry ${i + 1} starts on another disk`,
      );
    offset = end;
  }
  if (offset !== directory.length)
    throw new ZipStructureError(
      "inconsistent-directory",
      "the central directory holds more data than its entries",
    );
  return {
    fileSize,
    entries,
    comment,
    zip64,
    centralDirectoryOffset: directoryOffset,
    centralDirectorySize: directorySize,
  };
}

const SEGMENT_SPLIT = /[\\/]/;

/** Key under which two names would collide when extracted on a case-insensitive, normalizing filesystem. */
export function collisionKey(name: string): string {
  return name
    .normalize("NFC")
    .split(SEGMENT_SPLIT)
    .map((s) => s.replace(/[. ]+$/, ""))
    .join("/")
    .replace(/\/$/, "")
    .toLowerCase();
}

/** Checks a name for anything that could address a location outside the archive root or be read two ways. */
export function nameProblems(entry: ZipEntry): ArchiveProblem[] {
  const problems: ArchiveProblem[] = [];
  const add = (
    code: ProblemCode,
    message: string,
    severity: "error" | "warning" = "error",
  ) => problems.push({ code, severity, message, entry: entry.name });
  const name = entry.name;
  if (name.length === 0) add("invalid-entry-name", "has an empty name");
  if (/[\u0000-\u001f\u007f]/.test(name))
    add("invalid-entry-name", "has a control character in its name");
  if (/^[\\/]/.test(name) || /^[A-Za-z]:/.test(name))
    add("unsafe-path", "is an absolute path");
  const segments = name.replace(/[\\/]$/, "").split(SEGMENT_SPLIT);
  if (segments.includes(".."))
    add("unsafe-path", "contains a '..' path segment");
  else if (
    segments.slice(0, -1).some((s) => s === "" || s === ".") ||
    segments.at(-1) === "."
  ) {
    add("unsafe-path", "contains an empty or '.' path segment");
  }
  if (name.includes("\\"))
    add("backslash-separator", "uses '\\' as a path separator", "warning");
  for (const problem of extraFieldProblems(
    entry.centralExtra,
    name,
    "central directory",
  ))
    add(problem.code, problem.message);
  return problems;
}

const UNICODE_PATH_EXTRA = 0x7075;

/**
 * Checks an extra field block: its records must fill it exactly (a malformed block could hide a record from one
 * reader and not another), and an Info-ZIP Unicode Path record, which some extractors use instead of the entry name,
 * must be well formed and name the entry exactly.
 */
export function extraFieldProblems(
  extra: Uint8Array,
  name: string,
  where: "central directory" | "local header",
): { code: ProblemCode; message: string }[] {
  const records = parseExtraFields(extra);
  if (!records)
    return [
      {
        code: "invalid-extra-field",
        message: `has a malformed ${where} extra field`,
      },
    ];
  const problems: { code: ProblemCode; message: string }[] = [];
  for (const record of records) {
    if (record.id !== UNICODE_PATH_EXTRA) continue;
    // Version 1, CRC-32 of the header name, then the UTF-8 name.
    if (record.data.length < 5 || record.data[0] !== 1) {
      problems.push({
        code: "invalid-extra-field",
        message: `has a malformed Unicode Path extra field in its ${where}`,
      });
      continue;
    }
    let unicodeName: string | undefined;
    try {
      unicodeName = new TextDecoder("utf-8", { fatal: true }).decode(
        record.data.subarray(5),
      );
    } catch {
      unicodeName = undefined;
    }
    if (unicodeName !== name)
      problems.push({
        code: "ambiguous-name",
        message:
          unicodeName === undefined
            ? `has a Unicode Path extra field in its ${where} that is not valid UTF-8`
            : `has a Unicode Path extra field in its ${where} ('${unicodeName}') that differs from its name`,
      });
  }
  return problems;
}

/**
 * Structural checks of the central directory entries that need no entry data: names, duplicates, encryption,
 * compression methods, symlinks and size limits.
 */
export function entryProblems(
  directory: ZipDirectory,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): ArchiveProblem[] {
  const problems: ArchiveProblem[] = [];
  const seen = new Map<string, string>();
  let total = 0;
  for (const entry of directory.entries) {
    const add = (code: ProblemCode, message: string) =>
      problems.push({ code, severity: "error", message, entry: entry.name });
    problems.push(...nameProblems(entry));
    const key = collisionKey(entry.name);
    const other = seen.get(key);
    if (other !== undefined)
      add(
        "duplicate-entry",
        other === entry.name
          ? "appears more than once"
          : `collides with '${other}'`,
      );
    else seen.set(key, entry.name);
    if (
      entry.flags &
        (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION | FLAG_MASKED_HEADERS) ||
      entry.method === METHOD_AES
    )
      add("encrypted", "is encrypted");
    else if (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATE)
      add("unsupported-compression", `uses compression method ${entry.method}`);
    else if (
      entry.method === METHOD_STORED &&
      entry.compressedSize !== entry.uncompressedSize
    )
      add(
        "size-mismatch",
        "is stored but its compressed and uncompressed sizes differ",
      );
    const unixMode = entry.externalAttributes >>> 16;
    if (entry.versionMadeBy >> 8 === 3 && (unixMode & 0o170000) === 0o120000)
      add("symlink", "is a symbolic link");
    if (entry.isDirectory && entry.uncompressedSize !== 0)
      add("size-mismatch", "is a directory with data");
    if (entry.uncompressedSize > limits.maxEntryUncompressedBytes) {
      add(
        "entry-too-large",
        `expands to ${entry.uncompressedSize} bytes (limit ${limits.maxEntryUncompressedBytes})`,
      );
    }
    if (entry.uncompressedSize > limits.ratioFloorBytes) {
      const ratio = entry.uncompressedSize / Math.max(entry.compressedSize, 1);
      if (ratio > limits.maxCompressionRatio)
        add(
          "compression-ratio",
          `compression ratio ${Math.round(ratio)}:1 exceeds ${limits.maxCompressionRatio}:1`,
        );
    }
    total += entry.uncompressedSize;
  }
  if (total > limits.maxTotalUncompressedBytes) {
    problems.push({
      code: "archive-too-large",
      severity: "error",
      message: `expands to ${total} bytes in total (limit ${limits.maxTotalUncompressedBytes})`,
    });
  }
  return problems;
}

/**
 * Reads every local header, checks it against its central directory entry, and checks that entry data ranges lie
 * before the central directory without overlapping (overlapping entries are a known decompression-bomb technique).
 * Sets `dataOffset` and `localExtra` on each entry whose header is consistent.
 */
export async function localHeaderProblems(
  handle: FileHandle,
  directory: ZipDirectory,
): Promise<ArchiveProblem[]> {
  const problems: ArchiveProblem[] = [];
  const ranges: { start: number; end: number; name: string }[] = [];
  for (const entry of directory.entries) {
    const add = (code: ProblemCode, message: string) =>
      problems.push({ code, severity: "error", message, entry: entry.name });
    try {
      const end = await checkLocalHeader(handle, directory, entry, add);
      if (end !== undefined)
        ranges.push({ start: entry.localHeaderOffset, end, name: entry.name });
    } catch (error) {
      // An out-of-range 64-bit value or a short read: reported, never thrown, like every other structural problem.
      if (!(error instanceof ZipStructureError)) throw error;
      add(error.code, error.message);
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  // Bytes before the first entry make the file readable as something else too (polyglot or self-extracting archive).
  if (ranges.length > 0 && ranges[0].start !== 0) {
    problems.push({
      code: "unexpected-data",
      severity: "error",
      message: `${ranges[0].start} bytes precede the first entry`,
    });
  }
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start < ranges[i - 1].end) {
      problems.push({
        code: "overlapping-entries",
        severity: "error",
        message: `overlaps the data of '${ranges[i - 1].name}'`,
        entry: ranges[i].name,
      });
    } else if (ranges[i].start > ranges[i - 1].end) {
      problems.push({
        code: "unexpected-data",
        severity: "warning",
        message: `${ranges[i].start - ranges[i - 1].end} unreferenced bytes precede this entry`,
        entry: ranges[i].name,
      });
    }
  }
  const last = ranges.at(-1);
  if (last && last.end < directory.centralDirectoryOffset) {
    problems.push({
      code: "unexpected-data",
      severity: "warning",
      message: `${directory.centralDirectoryOffset - last.end} unreferenced bytes precede the central directory`,
    });
  }
  return problems;
}

/** Checks one local header; returns the end of the entry's data (and descriptor), or undefined when it is unusable. */
async function checkLocalHeader(
  handle: FileHandle,
  directory: ZipDirectory,
  entry: ZipEntry,
  add: (code: ProblemCode, message: string) => void,
): Promise<number | undefined> {
  if (entry.localHeaderOffset + 30 > directory.centralDirectoryOffset) {
    add(
      "local-header-mismatch",
      "its local header lies outside the entry data area",
    );
    return undefined;
  }
  const header = await readRange(handle, entry.localHeaderOffset, 30);
  if (header.readUInt32LE(0) !== SIG_LOCAL) {
    add("local-header-mismatch", "has no local header at its recorded offset");
    return undefined;
  }
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (dataOffset > directory.centralDirectoryOffset) {
    add(
      "local-header-mismatch",
      "its local header runs into the central directory",
    );
    return undefined;
  }
  const rest = await readRange(
    handle,
    entry.localHeaderOffset + 30,
    nameLength + extraLength,
  );
  const localName = rest.subarray(0, nameLength);
  const localExtra = Buffer.from(rest.subarray(nameLength));
  const flags = header.readUInt16LE(6);
  if (!Buffer.from(entry.rawName).equals(localName))
    add(
      "local-header-mismatch",
      "local header name differs from the central directory name",
    );
  const extraProblems = extraFieldProblems(
    localExtra,
    entry.name,
    "local header",
  );
  for (const problem of extraProblems) add(problem.code, problem.message);
  const records = parseExtraFields(localExtra);
  if (!records) return undefined;
  const localZip64 = records.find((r) => r.id === 0x0001);
  if (header.readUInt16LE(8) !== entry.method)
    add("local-header-mismatch", "local header compression method differs");
  if (flags !== entry.flags)
    add("local-header-mismatch", "local header flags differ");
  if (!(flags & FLAG_DATA_DESCRIPTOR)) {
    let localCompressed = header.readUInt32LE(18);
    let localUncompressed = header.readUInt32LE(22);
    if (localCompressed === 0xffffffff || localUncompressed === 0xffffffff) {
      const data =
        localZip64 &&
        Buffer.from(
          localZip64.data.buffer,
          localZip64.data.byteOffset,
          localZip64.data.byteLength,
        );
      if (!data || data.length < 16) {
        add(
          "local-header-mismatch",
          "local header has ZIP64 sizes without a ZIP64 extra field",
        );
        return undefined;
      }
      localUncompressed = u64(data, 0);
      localCompressed = u64(data, 8);
    }
    if (
      header.readUInt32LE(14) !== entry.crc32 ||
      localCompressed !== entry.compressedSize ||
      localUncompressed !== entry.uncompressedSize
    ) {
      add(
        "local-header-mismatch",
        "local header CRC or sizes differ from the central directory",
      );
    }
  }
  let end = dataOffset + entry.compressedSize;
  if (end > directory.centralDirectoryOffset) {
    add("local-header-mismatch", "its data runs into the central directory");
    return undefined;
  }
  if (flags & FLAG_DATA_DESCRIPTOR) {
    const available = Math.min(24, directory.centralDirectoryOffset - end);
    const tail =
      available > 0 ? await readRange(handle, end, available) : Buffer.alloc(0);
    const length = dataDescriptorLength(tail, entry, localZip64 !== undefined);
    if (length === undefined) {
      add(
        "local-header-mismatch",
        "its data descriptor is missing or differs from the central directory",
      );
      return undefined;
    }
    end += length;
  }
  entry.dataOffset = dataOffset;
  entry.localExtra = localExtra;
  return end;
}

/**
 * Length of the data descriptor at the start of `tail`, or undefined when no layout matches the central directory.
 * The descriptor has an optional signature, the CRC-32 and both sizes, 64-bit when the local header carries a ZIP64
 * extra field (APPNOTE 4.3.9). Writers disagree on both points, so every layout is tried, the expected one first, and
 * accepted only when its CRC-32 and sizes equal the central directory's.
 */
function dataDescriptorLength(
  tail: Buffer,
  entry: ZipEntry,
  zip64: boolean,
): number | undefined {
  for (const width of zip64 ? [8, 4] : [4, 8]) {
    for (const signature of [4, 0]) {
      const length = signature + 4 + 2 * width;
      if (length > tail.length) continue;
      if (signature && tail.readUInt32LE(0) !== SIG_DATA_DESCRIPTOR) continue;
      const size = (offset: number) =>
        width === 8
          ? tail.readBigUInt64LE(offset)
          : BigInt(tail.readUInt32LE(offset));
      if (
        tail.readUInt32LE(signature) === entry.crc32 &&
        size(signature + 4) === BigInt(entry.compressedSize) &&
        size(signature + 4 + width) === BigInt(entry.uncompressedSize)
      )
        return length;
    }
  }
  return undefined;
}

/** Streams an entry's raw (still compressed) data. Requires `dataOffset` from `localHeaderProblems`. */
export function rawEntryData(
  handle: FileHandle,
  entry: ZipEntry,
): AsyncGenerator<Buffer> {
  if (entry.dataOffset === undefined)
    throw new Error(`entry '${entry.name}' has no verified data offset`);
  return readChunks(handle, entry.dataOffset, entry.compressedSize);
}

/**
 * Decompresses an entry and passes its bytes to `sink`, never producing more than the declared uncompressed size.
 * Returns the CRC-32 and length actually produced; a mismatch with the central directory is reported by the caller.
 */
export async function inflateEntry(
  handle: FileHandle,
  entry: ZipEntry,
  sink: (chunk: Buffer) => void = () => {},
): Promise<{ crc32: number; size: number }> {
  let crc = 0;
  let size = 0;
  const limit = entry.uncompressedSize;
  const counter = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > limit)
        return callback(
          new ZipStructureError(
            "size-mismatch",
            `expands past its declared size of ${limit} bytes`,
          ),
        );
      crc = crc32(chunk, crc);
      sink(chunk);
      callback();
    },
  });
  const source = Readable.from(rawEntryData(handle, entry));
  if (entry.method === METHOD_STORED) await pipeline(source, counter);
  else {
    const inflater = createInflateRaw();
    await pipeline(source, inflater, counter);
    // The inflater stops at the end of the deflate stream and ignores anything after it. Padding would otherwise pass
    // verification and lower the declared compression ratio below the bomb limit.
    if (inflater.bytesWritten !== entry.compressedSize)
      throw new ZipStructureError(
        "corrupt-data",
        `${entry.compressedSize - inflater.bytesWritten} compressed bytes follow the end of its deflate stream`,
      );
  }
  return { crc32: crc >>> 0, size };
}

export async function openArchive(path: string): Promise<FileHandle> {
  return open(path, "r");
}
