# CBZ inspection and ComicInfo.xml (MANGA-003)

`packages/comicinfo` (`@manga/comicinfo`) reads CBZ archives safely and reads, merges and writes `ComicInfo.xml`. It has no network, database or UI code. The library scanner (MANGA-004) and the import engine (MANGA-009) build on its exports. It never extracts an archive to disk and never modifies an existing file.

## Contract

| Export | Purpose |
|---|---|
| `inspectCbz(path, { limits?, verifyContents?, maxComicInfoBytes? })` | Validates an archive and returns `CbzInspection`: `valid`, `contentsVerified`, entries, `pages` in reading order, the parsed root `ComicInfo.xml` (`absent`, `empty`, `parsed`, `invalid`, `unsafe` or `unread`) and typed `problems` (`code`, `severity`, `entry`). Corrupt or malicious archives are reported, not thrown; filesystem errors such as a missing file, or a disk read error (`EIO`) while contents are verified, are thrown rather than reported as corrupt data. `inspectHandle(handle, path, options)` does the same on an archive the caller already has open. |
| `parseComicInfo(bytes)` | Tolerant reader. Returns typed `fields`, `pages`, and the `unknown` and `invalid` items it could not map, with their raw text: undefined elements and attributes (on any element), children and text inside `<Page>`, `<Pages>` or the root, and repeated elements after the first. Namespaces are resolved: only namespace declarations and the real `xsi` schema-location hints are ignored, while `xsi:nil`, `xsi:type`, a rebound `xsi` prefix or a prefixed `o:Image` are kept as evidence. An empty element takes its XSD default (`<Count/>` is -1, `<Manga/>` is `Unknown`). Values are trimmed of XSD whitespace only (space, tab, CR, LF). |
| `validateComicInfo(document)`, `validateComicInfoXml(bytes)` | Strict validation against the pinned schema. The XML variant decodes like the reader and also checks element order, duplicates and namespaces: the schema has no target namespace, so any element in a namespace, and any namespaced attribute other than a namespace declaration or an `xsi` schema-location hint, is reported. Enumeration values (`Manga`, `BlackAndWhite`, `AgeRating`) are checked as written, because their base type keeps whitespace. |
| `mergeComicInfo(existing, proposal, { replace?, confirmedRightToLeft? })` | Merges catalog metadata into existing XML and returns the document plus a per-field change list (`added`, `replaced`, `kept-existing`, `unchanged`). |
| `serializeComicInfo(document)` | UTF-8 XML in schema order. It refuses anything that does not validate. |
| `writeCbzWithComicInfo({ sourcePath, destinationPath, document, dropUnrepresentable?, confirmedRightToLeft? })` | Copy-on-write: creates a new archive with the given `ComicInfo.xml`. |
| `DEFAULT_ZIP_LIMITS`, `COMICINFO_SCHEMA`, `COMICINFO_FIELDS` | Limits and the pinned schema table. |

## Pinned schema

[Anansi ComicInfo v2.0](https://github.com/anansi-project/comicinfo/blob/75d00db57927bf6776717fc1060cb7f594186cb3/schema/v2.0/ComicInfo.xsd), the latest stable version; v2.1 is still a draft.
- The XSD is vendored as `packages/comicinfo/schema/ComicInfo-v2.0.xsd` (SHA-256 `3d9109ef…311c`), from commit `75d00db` (8 March 2023).
- `schema.ts` describes the same elements, types and enumerations. A test parses the vendored XSD and fails if the two ever differ.

Only v2.0 elements can be written; ISBNs, GTINs and external IDs stay in PostgreSQL (spec section 8). v2.0's `xs:sequence` has no wildcard, so an element it does not define (for example v2.1's `Tags`, `GTIN` or `Translator`) makes the document invalid.
- **Reading** keeps such elements in `unknown`.
- **Writing** refuses a document that still holds unknown or invalid items, unless the caller passes `dropUnrepresentable: true`. The writer also compares against the source's own `ComicInfo.xml`, because the new file replaces it: the source's unknown and invalid items, or the whole file when it could not be read, need the same explicit drop even when the caller's document never mentioned them. Every dropped item is returned once in `WriteResult.dropped`, so the import review can show them.
- The original archive keeps its XML unchanged, so nothing is lost silently.

`Manga=YesAndRightToLeft` is never set by default. A proposal that sets it is refused unless `confirmedRightToLeft: true` is passed, both by `mergeComicInfo` and by the writer, so a document built without the merge cannot skip the check. The writer needs no confirmation when the source's `ComicInfo.xml` already says `YesAndRightToLeft`. Existing values are kept unless the field is listed in `replace`.

## Archive checks

The ZIP reader in `zip.ts` is written for untrusted input rather than taken from a dependency, so every check below is explicit and tested (`tests/cbz-archive.test.ts`).

| Check | Result |
|---|---|
| End of central directory found exactly at the end of the file, single disk (including each entry's ZIP64 disk number); ZIP64 records supported | `not-a-zip`, `unexpected-data`, `multi-disk` |
| Central directory within the file, entry count and size consistent | `truncated-central-directory`, `inconsistent-directory` |
| No data before the first entry (polyglot or self-extracting) or after the end record | `unexpected-data` (error); gaps between entries are a warning |
| Entry count, central directory size, per-entry and total uncompressed size | `too-many-entries`, `central-directory-too-large`, `entry-too-large`, `archive-too-large` |
| Compression ratio of entries over 1 MiB | `compression-ratio` |
| Names: absolute, drive letter, `..`, empty or `.` segments, control characters, invalid UTF-8, an Info-ZIP Unicode Path field (central or local) that differs from the name | `unsafe-path`, `invalid-entry-name`, `ambiguous-name` |
| Extra fields, central and local, whose records do not fill them exactly, and malformed Unicode Path records | `invalid-extra-field` |
| Duplicates, compared as a case-insensitive, NFC-normalized filesystem would (trailing dots and spaces stripped, `\` as a separator) | `duplicate-entry` |
| Encryption (traditional, strong, AES) and compression methods other than stored and deflate | `encrypted`, `unsupported-compression` |
| Symbolic links | `symlink` |
| Every local header agrees with its central entry (name, method, all flags, CRC-32 and sizes); a data descriptor, read with or without its signature and with 32- or 64-bit sizes, holds the central CRC-32 and sizes; entry data ranges do not overlap. A 64-bit value that does not fit is reported, not thrown | `local-header-mismatch`, `overlapping-entries`, `inconsistent-directory` |
| With `verifyContents` (default): every entry, directories and empty files included, decompressed in memory, output capped at its declared size, CRC-32 checked. A deflated entry must hold a complete deflate stream that uses exactly its compressed size, because trailing bytes would otherwise lower its declared ratio past the bomb check | `size-mismatch`, `crc-mismatch`, `corrupt-data` |
| Pages: image extensions in natural, case-insensitive path order, data checked against image signatures; hidden and `__MACOSX` files are not pages | `no-pages` (error), `page-not-image`, `ignored-entry` |
| `ComicInfo.xml` at the root (case-insensitive), at most 1 MiB, no DOCTYPE, DTD or entities | `comicinfo-invalid`, `comicinfo-unsafe`, `comicinfo-not-at-root`, `comicinfo-name-case`, `comicinfo-page-reference` (warnings) |

Contents are decompressed only after the structure passes, so a ratio bomb or an overlapping archive is never inflated. A broken `ComicInfo.xml` is a metadata warning, not archive corruption.

Default limits: 10,000 entries; 16 MiB central directory; 512 MiB per entry; 8 GiB in total; ratio 100:1 for entries over 1 MiB; 1 MiB `ComicInfo.xml`. The scanner and importer can override them per call.

## Writer guarantees

`writeCbzWithComicInfo`:
1. Refuses a destination that exists or is the source, and a document that does not validate. It opens the source once and inspects it through that handle with contents verified, refusing it unless it is valid; the copy reads the same handle, so replacing the source path cannot swap in uninspected bytes.
2. Writes to a private staging directory (`mkdtemp`, named `.comicinfo-staging-…`) next to the destination, never to the destination itself. It writes every source entry in its original order, with its name, timestamps, attributes, comments, extra fields and **compressed bytes** unchanged. Only the root `ComicInfo.xml` is new: it replaces the existing one in the same position, or is appended at the end. Data descriptors are folded into the local headers, and ZIP64 records are written when sizes or offsets need them. The archive comment is kept.
3. Syncs the file, then checks that the opened source's size and modification time (nanoseconds) did not change during the write.
4. Re-inspects the staged output with contents verified. It compares every copied entry with the source by name, position, method, sizes, CRC-32 and SHA-256 of the compressed bytes, and checks that the written `ComicInfo.xml` matches the document.
5. Publishes the verified archive with a hard link to the destination name. Creating a link fails if the name already exists, so a file that appeared at the destination during the write is never replaced, and the write fails. The destination filesystem must support hard links; if it does not, the write fails without publishing.
6. Cleans up only what it created: the staged file by name, then its staging directory if empty. The destination path is never deleted, after success or failure. Nothing else is deleted or renamed.

The [import engine](importer.md) pins the source and staging directory descriptors when calling this writer. It handles collisions, crash recovery and atomic publication of a verified copy under a new name.

## Operations and rollback

The package itself has no migration. The scanner and importer use it, so roll back those consumers together with any incompatible changes to this package. Tests use only synthetic archives generated in a fresh temporary directory, never a real library path.
