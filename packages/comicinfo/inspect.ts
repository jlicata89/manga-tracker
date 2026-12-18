import type { FileHandle } from "node:fs/promises";
import {
  DEFAULT_MAX_COMICINFO_BYTES,
  parseComicInfo,
  type ComicInfoDocument,
} from "./comicinfo.ts";
import {
  DEFAULT_ZIP_LIMITS,
  ZipStructureError,
  entryProblems,
  inflateEntry,
  localHeaderProblems,
  openArchive,
  readZipDirectory,
  type ArchiveProblem,
  type ZipDirectory,
  type ZipEntry,
  type ZipLimits,
} from "./zip.ts";

export interface InspectOptions {
  limits?: Partial<ZipLimits>;
  /** Decompress every entry and check its CRC-32 and size (default true). `false` checks structure only. */
  verifyContents?: boolean;
  maxComicInfoBytes?: number;
}

export interface PageInfo {
  /** 0-based position in reading order. */
  index: number;
  name: string;
  uncompressedSize: number;
  crc32: number;
}

export type ComicInfoStatus =
  "absent" | "empty" | "parsed" | "invalid" | "unsafe" | "unread";

export interface CbzInspection {
  path: string;
  fileSize: number;
  /** True when no problem of severity "error" was found. */
  valid: boolean;
  /** Whether entry contents were decompressed and verified. */
  contentsVerified: boolean;
  entries: {
    name: string;
    isDirectory: boolean;
    compressedSize: number;
    uncompressedSize: number;
    crc32: number;
    method: number;
  }[];
  /** Image entries in reading order (natural sort of their paths). */
  pages: PageInfo[];
  comicInfo: {
    status: ComicInfoStatus;
    entryName?: string;
    document?: ComicInfoDocument;
    warnings: string[];
  };
  problems: ArchiveProblem[];
}

export const PAGE_EXTENSIONS = [
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".avif",
  ".jxl",
  ".bmp",
] as const;
const COMICINFO_NAME = "comicinfo.xml";

const collator = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});
/** Reading order: natural (numeric-aware), case-insensitive comparison of the full entry path. */
export const comparePagePaths = (a: string, b: string) =>
  collator.compare(a.replace(/\\/g, "/"), b.replace(/\\/g, "/")) ||
  (a < b ? -1 : a > b ? 1 : 0);

function isIgnoredPath(name: string): boolean {
  return name
    .split(/[\\/]/)
    .some(
      (segment) =>
        segment.startsWith(".") ||
        segment === "__MACOSX" ||
        segment.toLowerCase() === "thumbs.db",
    );
}

export function isPageEntry(
  entry: Pick<ZipEntry, "name" | "isDirectory">,
): boolean {
  if (entry.isDirectory || isIgnoredPath(entry.name)) return false;
  const lower = entry.name.toLowerCase();
  return PAGE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** The root ComicInfo.xml entry, matched case-insensitively (Windows tools vary the case). */
export function findComicInfoEntry(
  entries: readonly ZipEntry[],
): ZipEntry | undefined {
  return entries.find(
    (e) => !e.isDirectory && e.name.toLowerCase() === COMICINFO_NAME,
  );
}

// Leading bytes of the supported image formats.
function looksLikeImage(head: Buffer): boolean {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  return (
    starts(0xff, 0xd8, 0xff) || // JPEG
    starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) || // PNG
    starts(0x47, 0x49, 0x46, 0x38) || // GIF
    (starts(0x52, 0x49, 0x46, 0x46) &&
      head.subarray(8, 12).toString("latin1") === "WEBP") ||
    head.subarray(4, 8).toString("latin1") === "ftyp" || // AVIF (ISO BMFF)
    starts(0xff, 0x0a) || // JPEG XL codestream
    starts(0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20) || // JPEG XL container
    starts(0x42, 0x4d) // BMP
  );
}

/** An operating-system error (it names a system call), as opposed to bad archive data or a zlib error. */
function isFilesystemError(error: unknown): boolean {
  return (
    !(error instanceof ZipStructureError) &&
    typeof error === "object" &&
    error !== null &&
    "syscall" in error
  );
}

/**
 * Inspects a CBZ without extracting it: validates the ZIP structure against `limits`, checks every local header,
 * optionally decompresses every entry to verify its CRC-32 and size, lists the pages in reading order and reads the
 * root ComicInfo.xml. Corrupt or malicious archives are reported in `problems` (never thrown); filesystem errors such
 * as a missing file are thrown.
 */
export async function inspectCbz(
  path: string,
  options: InspectOptions = {},
): Promise<CbzInspection> {
  const handle = await openArchive(path);
  try {
    return await inspectHandle(handle, path, options);
  } finally {
    await handle.close();
  }
}

/** `inspectCbz` on an archive the caller has open, so a later copy reads exactly the bytes that were inspected. */
export async function inspectHandle(
  handle: FileHandle,
  path: string,
  options: InspectOptions = {},
): Promise<CbzInspection> {
  return inspectOpen(
    handle,
    path,
    { ...DEFAULT_ZIP_LIMITS, ...options.limits },
    options.verifyContents ?? true,
    options.maxComicInfoBytes ?? DEFAULT_MAX_COMICINFO_BYTES,
  );
}

async function inspectOpen(
  handle: FileHandle,
  path: string,
  limits: ZipLimits,
  verifyContents: boolean,
  maxComicInfoBytes: number,
): Promise<CbzInspection> {
  const result: CbzInspection = {
    path,
    fileSize: (await handle.stat()).size,
    valid: false,
    contentsVerified: false,
    entries: [],
    pages: [],
    comicInfo: { status: "unread", warnings: [] },
    problems: [],
  };
  let directory: ZipDirectory;
  try {
    directory = await readZipDirectory(handle, limits);
  } catch (error) {
    if (!(error instanceof ZipStructureError)) throw error;
    result.problems.push({
      code: error.code,
      severity: "error",
      message: error.message,
    });
    return result;
  }
  result.entries = directory.entries.map((e) => ({
    name: e.name,
    isDirectory: e.isDirectory,
    compressedSize: e.compressedSize,
    uncompressedSize: e.uncompressedSize,
    crc32: e.crc32,
    method: e.method,
  }));
  result.problems.push(...entryProblems(directory, limits));
  result.problems.push(...(await localHeaderProblems(handle, directory)));
  const structurallySound = !result.problems.some(
    (p) => p.severity === "error",
  );

  // Contents are only decompressed when the structure is sound: a bomb or overlapping archive is never inflated.
  if (verifyContents && structurallySound) {
    for (const entry of directory.entries) {
      // Every entry is verified, directories and empty files included: an empty stored entry costs nothing, a
      // deflated entry must hold a complete deflate stream, and an empty page still gets its image check.
      let head = Buffer.alloc(0);
      try {
        const { crc32, size } = await inflateEntry(handle, entry, (chunk) => {
          if (head.length < 16)
            head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
        });
        if (size !== entry.uncompressedSize) {
          result.problems.push({
            code: "size-mismatch",
            severity: "error",
            message: `expands to ${size} bytes, not the declared ${entry.uncompressedSize}`,
            entry: entry.name,
          });
        } else if (crc32 !== entry.crc32) {
          result.problems.push({
            code: "crc-mismatch",
            severity: "error",
            message: "CRC-32 does not match its data",
            entry: entry.name,
          });
        } else if (isPageEntry(entry) && !looksLikeImage(head)) {
          result.problems.push({
            code: "page-not-image",
            severity: "warning",
            message:
              "has an image extension but its data is not a recognized image format",
            entry: entry.name,
          });
        }
      } catch (error) {
        // A failing disk or share is not a corrupt archive: filesystem errors are thrown, like a missing file.
        if (isFilesystemError(error)) throw error;
        const code =
          error instanceof ZipStructureError ? error.code : "corrupt-data";
        result.problems.push({
          code,
          severity: "error",
          message: `cannot be decompressed: ${(error as Error).message}`,
          entry: entry.name,
        });
      }
    }
    result.contentsVerified = !result.problems.some(
      (p) => p.severity === "error",
    );
  }

  for (const entry of directory.entries) {
    if (!entry.isDirectory && isIgnoredPath(entry.name)) {
      result.problems.push({
        code: "ignored-entry",
        severity: "warning",
        message: "is a hidden or system file and is not treated as a page",
        entry: entry.name,
      });
    }
  }
  result.pages = directory.entries
    .filter(isPageEntry)
    .sort((a, b) => comparePagePaths(a.name, b.name))
    .map((e, index) => ({
      index,
      name: e.name,
      uncompressedSize: e.uncompressedSize,
      crc32: e.crc32,
    }));
  if (result.pages.length === 0)
    result.problems.push({
      code: "no-pages",
      severity: "error",
      message: "contains no image pages",
    });

  const nested = directory.entries.find(
    (e) => !e.isDirectory && /[\\/]comicinfo\.xml$/i.test(e.name),
  );
  if (nested)
    result.problems.push({
      code: "comicinfo-not-at-root",
      severity: "warning",
      message: "is a ComicInfo.xml outside the archive root and is ignored",
      entry: nested.name,
    });
  const comicInfoEntry = findComicInfoEntry(directory.entries);
  if (!comicInfoEntry) {
    result.comicInfo.status = "absent";
  } else {
    result.comicInfo.entryName = comicInfoEntry.name;
    if (comicInfoEntry.name !== "ComicInfo.xml") {
      result.problems.push({
        code: "comicinfo-name-case",
        severity: "warning",
        message:
          "is named with non-standard case; some readers only look for 'ComicInfo.xml'",
        entry: comicInfoEntry.name,
      });
    }
    await readComicInfo(
      handle,
      comicInfoEntry,
      structurallySound,
      maxComicInfoBytes,
      result,
    );
  }
  result.valid = !result.problems.some((p) => p.severity === "error");
  return result;
}

async function readComicInfo(
  handle: FileHandle,
  entry: ZipEntry,
  structurallySound: boolean,
  maxBytes: number,
  result: CbzInspection,
) {
  if (!structurallySound) return; // stays "unread": the archive itself is unsafe
  if (entry.uncompressedSize > maxBytes) {
    result.comicInfo.status = "unsafe";
    result.problems.push({
      code: "comicinfo-unsafe",
      severity: "warning",
      message: `is ${entry.uncompressedSize} bytes (limit ${maxBytes}); not read`,
      entry: entry.name,
    });
    return;
  }
  const chunks: Buffer[] = [];
  try {
    const { crc32, size } = await inflateEntry(handle, entry, (c) =>
      chunks.push(c),
    );
    if (crc32 !== entry.crc32 || size !== entry.uncompressedSize) return; // reported by content verification
  } catch (error) {
    if (isFilesystemError(error)) throw error;
    return;
  }
  const parsed = parseComicInfo(Buffer.concat(chunks), { maxBytes });
  result.comicInfo.status = parsed.status;
  if (parsed.status === "parsed") {
    result.comicInfo.document = parsed.document;
    result.comicInfo.warnings = parsed.warnings;
    for (const page of parsed.document.pages ?? []) {
      if (page.Image < 0 || page.Image >= result.pages.length) {
        result.problems.push({
          code: "comicinfo-page-reference",
          severity: "warning",
          message: `<Page Image="${page.Image}"> refers to no page (archive has ${result.pages.length})`,
          entry: entry.name,
        });
      }
    }
  } else if (parsed.status === "empty") {
    result.comicInfo.warnings = parsed.warnings;
  } else {
    // An unreadable ComicInfo.xml does not make the pages unreadable; it is a metadata problem, not archive corruption.
    result.problems.push({
      code:
        parsed.status === "unsafe" ? "comicinfo-unsafe" : "comicinfo-invalid",
      severity: "warning",
      message: parsed.reason,
      entry: entry.name,
    });
  }
}
