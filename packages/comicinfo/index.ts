// @manga/comicinfo: safe, read-only CBZ inspection and ComicInfo.xml read/merge/write (MANGA-003).
// Consumed by the library scanner (MANGA-004) and the import engine (MANGA-009). See docs/comicinfo.md.
export * from "./schema.ts";
export {
  DEFAULT_MAX_COMICINFO_BYTES,
  ComicInfoPolicyError,
  ComicInfoValidationError,
  emptyDocument,
  mergeComicInfo,
  parseComicInfo,
  serializeComicInfo,
  validateComicInfo,
  validateComicInfoXml,
  withoutUnrepresentable,
  type ComicInfoDocument,
  type ComicInfoParseResult,
  type ComicInfoProposal,
  type FieldChange,
  type InvalidValue,
  type MergeOptions,
  type UnknownItem,
  type ValidationProblem,
} from "./comicinfo.ts";
export {
  PAGE_EXTENSIONS,
  comparePagePaths,
  inspectCbz,
  inspectHandle,
  isPageEntry,
  type CbzInspection,
  type ComicInfoStatus,
  type InspectOptions,
  type PageInfo,
} from "./inspect.ts";
export {
  DEFAULT_ZIP_LIMITS,
  type ArchiveProblem,
  type ProblemCode,
  type ZipLimits,
} from "./zip.ts";
export {
  CbzWriteError,
  writeCbzWithComicInfo,
  type WriteOptions,
  type WriteResult,
} from "./writer.ts";
