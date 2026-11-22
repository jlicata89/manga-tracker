# Manga Library Tracker — Agent Implementation Specification

**Document status:** Build-ready product requirements and engineering contract  
**Version:** 1.1  
**Prepared:** 2026-11-22  
**Working project name:** Manga Tracker (renameable)  
**Repository baseline:** Greenfield application. Prior ComicApp has been abandoned; do not use it as a dependency or assume code reuse.  
**Primary use case:** Self-hosted manager for locally owned CBZ manga, inspired by Mylar3, focused on English-language publications.

> **Instructions for coding agents:** Treat this file as the product contract. Implement in phases, create tests for every acceptance criterion, and do not invent publisher APIs or assume permission to scrape. Where an external contract is unknown, implement a documented adapter interface with fixture-backed tests, record the uncertainty, and continue with work that does not depend on it. Do not bypass anti-bot measures. Never delete/overwrite user files without a tested safe workflow.

## 1. Product objective

Build a browser-accessible, self-hosted application that:

1. Catalogs English-language manga **series and their specific English edition releases** using publisher websites and supplemental metadata services.
2. Scans one or more existing library roots for **CBZ** files; determines what is owned, missing, duplicated, or unidentifiable without altering files by default.
3. Monitors an incoming/holding folder for new CBZs; validates and identifies each file, writes/updates archive metadata, and safely organizes accepted files into the configured library.
4. Automatically accepts a candidate only if its **calibrated confidence is >= 0.95** and all hard safety/identity gates pass; otherwise presents a review queue with clear alternatives and evidence.
5. Tracks upcoming and published **English release dates**, separated by physical/digital edition, and displays library coverage, missing volumes, and expected releases.
6. Integrates cleanly with **Komga** through standards-compatible `ComicInfo.xml` and optional library-refresh integration (not required for MVP).

This is a **cataloger/organizer**, not a downloader, DRM bypass tool, or unauthorized content acquisition system. Do not scrape or retrieve copyrighted book page images from publishers; only use permitted bibliographic metadata and appropriately licensed cover references.

## 2. Technology baseline and boundaries

### Recommended stack

| Layer | Preferred choice | Reason |
|---|---|---|
| Frontend | Next.js + TypeScript | Familiar UI framework; server-rendered list/detail pages |
| Backend | Node.js 24 LTS + TypeScript + Fastify (or Express if existing repository uses it) | Typed API + adapters + workers |
| Database | PostgreSQL 17+ with Prisma/Drizzle migrations | Durable relational catalog, identities, provenance and jobs |
| Queue/cache | Redis + BullMQ | Rate-controlled crawl, scans, imports, retries |
| Filesystem | Host mounts via Docker Compose | Efficient access to local/NAS CBZ and inbox folders |
| Image processing | `sharp` (optional for local cover thumbnails) | Thumbnails from local CBZ covers |
| XML/archive | Maintained streaming ZIP library + strict XML parser | Safe inspection and atomic metadata rewrite |
| Tests | Vitest, Playwright, Testcontainers | Unit, adapter contract, DB and end-to-end coverage |
| Deployment | Docker Compose | NAS/Unraid-ready |

Build this application as a **new standalone codebase**; the previous ComicApp project is abandoned and must not be treated as the starting point. Keep collectors, matching, scanning and archive mutation independent of the UI and API framework.

**Environment assumptions:** Large libraries (100,000+ files possible), network shares, Windows filename interoperability, and Unraid/Docker deployment. No hard-coded path, OS, timezone or one-disk assumptions. Library roots may be read-only; separate holding, staging and output paths may be writable.

### Non-goals for initial releases

No automatic acquisition/downloading, reader implementation, OCR of manga pages, image-based identification, CBR rewriting, cloud account sync, mobile native apps, or multi-user permissions beyond an admin account. Architect extension points but don't let these block MVP.

## 3. Key domain rules (mandatory)

**Separate these entities:**

- **Work:** the underlying creative manga title; includes translated, romanized, and alternate names.
- **Series/English publication:** publisher/imprint, market (US/English), publication status, and relationship to the work.
- **Edition:** print, digital, omnibus, deluxe, collector's, box set, revised edition, etc. ISBN and edition IDs belong here where applicable.
- **Release/volume:** volume number or normalized range, issue/chapter grouping if applicable, edition, release date(s), date precision, source and status.
- **Owned file:** immutable file identity plus physical path, CBZ inspection, hashes and association with an exact release/edition or provisional match.
- **Metadata claim:** `(entity, field, value, source, URL/source ID, fetched_at, source_publication_date?, confidence, edition/format, language)`; retain claims and disagreements rather than silently overwriting.

A Japanese original release and its English licensed edition are **different releases**. Do not use Japanese dates as English dates. A publisher's *print* date must not overwrite a *digital* date. A book's announcement, preorder, on-sale and actual release dates have distinct semantics. Omnibus 1 containing Japanese volumes 1–3 is **not** equivalent to English singles 1, 2 and 3 for ownership purposes unless user explicitly configures a coverage mapping. Do not infer that absent ISBN means no publication.

**Identity hierarchy:** exact verified ISBN-13 / publisher product ID / persisted manual source link > persisted user-approved match > corroborated title+publisher+edition+volume > fuzzy title-only. Prefer no match to a wrong match.

## 4. Metadata acquisition and source policy

### Required provider adapters

Implement separate adapters for:

| Provider | Purpose | Implementation priority |
|---|---|---|
| Kodansha US | English title, volume, dates, ISBN, format, creators, cover | P0 |
| VIZ | English manga series, volumes, release calendar, format | P0 |
| Seven Seas | Series/volume pages, release listings, ISBN, format, imprint | P0 |
| ComicVine | Supplemental comic/volume/issue metadata via authenticated API | P0, when configured |
| Yen Press | English series and release calendar | P1 |
| Dark Horse | English editions, where discoverable and permitted | P1 |
| MangaUpdates | Secondary work/series aliases and identifiers, not authority for English on-sale dates | P1 |
| Manually entered data / locally embedded ComicInfo | Always available, with provenance | P0 |

**Specific verified discovery entry points (as of document date; revalidate before production):**

- Kodansha: `https://kodansha.us/calendar/?type=manga`
- VIZ: `https://www.viz.com/calendar/2026/11` (calendar uses year/month paths; inspect navigation rather than assuming all months are identical)
- Seven Seas: `https://sevenseasentertainment.com/release-dates/` and per-series pages
- Yen Press: `https://yenpress.com/calendar`
- ComicVine: `https://comicvine.gamespot.com/api/` (API key required)
- MangaUpdates API documentation: `https://mangaupdates.apidocumentation.com/`
- ComicInfo schema: `https://github.com/anansi-project/comicinfo`

A publisher website is not automatically a public programmatic API. For each provider, first inspect **terms, robots guidance, actual HTML/structured data, and rate limits**; use documented APIs/feeds/structured data when legitimately available. Crawling must identify itself with a descriptive user agent, have configurable low request frequency and concurrency, honor 429/Retry-After, ETags/Last-Modified, and cache. No CAPTCHA circumvention, proxy rotation to bypass blocking, or access to account/paywalled pages without permission. If access is disallowed/unreliable, disable that adapter gracefully and keep manual entry/other sources functional. Store parser fixtures (sanitized excerpts or legally permissible synthetic fixtures); do not depend on live websites in CI.

### Adapter contract

```ts
interface MetadataProvider {
  id: string;
  capabilities: ReadonlySet<'searchSeries'|'getSeries'|'getReleases'|'getRelease'|'getCalendar'>;
  searchSeries(query: string, context?: { language?: string; publisher?: string }): Promise<ProviderResult<SeriesCandidate[]>>;
  getSeries?(providerId: string): Promise<ProviderResult<SeriesCandidate>>;
  getReleases?(providerSeriesId: string): Promise<ProviderResult<ReleaseCandidate[]>>;
  getRelease?(providerReleaseId: string): Promise<ProviderResult<ReleaseCandidate>>;
  getCalendar?(range: { from: string; to: string }): Promise<ProviderResult<ReleaseCandidate[]>>;
}

type ProviderResult<T> = {
  data: T;
  sourceUrl: string;
  fetchedAt: string;
  warnings: string[];
  // Include source IDs, external pagination cursor, and explicit unavailable fields
};
```

**Requirements:** stable external IDs when possible; pagination; retries with jitter; per-host rate budget; circuit breaker on repeated failures; schema validation of external responses; parser version tracking; stale-while-revalidate cache; source health dashboard; scheduled backfill + incremental updates. Never fabricate missing metadata. Cite a source URL and retrieval timestamp for every external claim.

### Field conflict resolution

- For **English edition release date, publisher, ISBN, and format**, official **matching publisher edition/product page** takes precedence, with a clear distinction between print/digital.
- For **series-level aliases/genres**, corroborated aggregators can enrich publisher data without replacing established canonical identity.
- Embedded ComicInfo is evidence but not necessarily verified truth; any user-locked values are authoritative for display/writeback.
- When two high-quality sources disagree, store both and flag for review if the disagreement affects identity, edition, volume, or exact date; otherwise keep canonical according to field-specific policy and display provenance.
- Never replace a precise date with a coarser date or a known value with null. Preserve prior changes and audit history.

## 5. Library scanning

### Configuration

Admin can set multiple library roots, one or more holding/inbox roots, staging root, target root, filesystem path mappings, naming template, excluded directories, scan schedule, and dry-run mode. Validate mappings and reject source/target overlap that could cause loops. Preserve Unicode names; normalize for matching only, never blindly for stored filenames.

### Scanner behavior

1. Enumerate `.cbz` files recursively with bounded concurrency and a cursor/checkpoint; do not follow symlinks outside configured roots. Handle renamed/moved files and permission errors.
2. Index `(root, relative_path, size, mtime_ns, inode/file_id if available, last_seen)` without immediately hashing every large file. Use fingerprint strategy: fast change detection then SHA-256 on new/changed files or when dedup certainty is needed; optionally schedule full hashing with throttling.
3. Validate ZIP central directory, decompression safety, entry count, uncompressed-size ratio and limits, path traversal, duplicate entry names, encryption, CRC when appropriate; check image/page existence and order.
4. Parse `ComicInfo.xml` if present (namespace/tolerant read, strict safe write) and extract title, series, number, volume, publisher, year/month/day, writer/artist, manga direction, ISBN or URL references when present. Parse filename and parent directories as alternate evidence.
5. Match to release/edition, store proposed confidence and reasons, and mark owned when verified. Show `unmatched`, `pending review`, `owned`, `duplicate`, `missing on disk`, `corrupt`, `ignored` distinctly.
6. A disappearing file must **not** automatically delete series/catalog or another physical file. Mark missing after a completed scan, configurable grace period, and root availability check; offline network share != deleted file.
7. Rescans are idempotent and incremental. Build a full reindex/repair mode with checkpoints and progress.

**Duplicate rules:** identical SHA-256 = byte duplicate; different hash but same release = alternate copy/variant (review or multi-copy policy). Never auto-delete either. Same filename alone is not proof of duplicate.

## 6. Inbox processing pipeline

**State machine:** `DISCOVERED -> STABILIZING -> VALIDATING -> EXTRACTING -> MATCHING -> {AUTO_APPROVED | NEEDS_REVIEW | QUARANTINED} -> STAGING -> WRITING_METADATA -> VERIFYING -> COMMITTING -> IMPORTED` plus `FAILED_RETRYABLE`, `FAILED_PERMANENT`, `CANCELLED`.

**Detailed steps:**

1. Watch inbox with filesystem notifications **plus periodic reconciliation** (NAS/network shares can drop events).
2. Wait until source file size/mtime stable over configurable scans/time and file is readable; enforce max wait/retry.
3. Verify archive integrity and deny unsafe entries. Quarantine invalid CBZ in a dedicated configurable directory with reason; never open untrusted paths outside sandbox.
4. Extract `ComicInfo.xml`, filename/parent tokens, archive image count and optionally first local page as thumbnail. Do not send page images to a remote matching service.
5. Search candidate titles/editions/volumes, score with the matching engine, and save all evidence.
6. Auto-approve only when decision policy in section 7 passes. Otherwise create a review item; original stays untouched in inbox or moves to a *non-destructive* pending folder per configuration.
7. After approval, **copy** original into staging on the target filesystem, rewrite only `ComicInfo.xml` while preserving page bytes and ordering, fsync where supported, validate output ZIP and metadata, calculate hashes and manifest, then atomically rename to final filename if same filesystem. Cross-filesystem moves require copy+verify+rename strategy.
8. If destination exists, compare hashes/release identity and apply explicit conflict policy: skip identical, retain both with collision-safe name, or require review. **Never overwrite by default.**
9. Record DB transaction and audit event, mark imported; only then optionally move source into an archive/processed folder. Default: **retain original** for a configurable retention interval, and never destructively delete it in MVP.
10. On crash/restart, reconcile job manifests so every file lands in one of: original intact, staged recoverable, or verified committed. No half-written final CBZs.

Add dry-run previews, manual retry, batch review with safeguards, cancellation at safe checkpoints, and processing reports. Whitelist writable roots and prevent directory traversal via paths, archive names and templates. Processing never requires root privileges.

## 7. Matching and the 95% confidence rule

**Important distinction:** a fuzzy similarity score of 0.95 is **not** a probability of correctness. Implement a transparent candidate scorer initially, collect labeled approvals/rejections, and **calibrate** into a probability on a held-out test set before enabling automatic import. Before calibration is demonstrated, return `NEEDS_REVIEW` for all fuzzy matches; an exact verified ISBN + consistent volume/edition may use a narrow, separately tested deterministic auto-approval rule.

### Candidate signals (first-pass ranking only; weights provisional)

| Signal | Example | Provisional rank weight |
|---|---|---:|
| Verified ISBN-13 / publisher product ID | ISBN in ComicInfo agrees with a matching English volume edition | 0.32 |
| Normalized title + known aliases | English title, romanization, punctuation, title variants | 0.24 |
| Volume/chapter/omnibus number | Explicit volume 12, or omnibus 2 | 0.18 |
| Publisher/imprint | VIZ vs Kodansha | 0.09 |
| Edition/format/language | Print/digital/omnibus, English | 0.09 |
| Existing embedded metadata & directory context | Series, year, title clues | 0.05 |
| Date/creator corroboration | Creator, publication year | 0.03 |

Normalized score may aid candidate ranking; calibrate independent confidence using labeled examples and reliability plots. Scores from correlated sources are not independent. Model per-candidate features, top-1 vs top-2 margin, missing-field rate, provider conflicts and source quality.

### Hard gates before any auto-import

- Confidence **>= 0.95 calibrated** on validated evaluation data; candidate gap meets calibrated ambiguity threshold.
- **No** conflicting verified ISBN, publisher identity, release number/range, language, edition, or higher-quality source.
- Volume/edition fully identifiable. No forced guesses from only series title.
- Not a duplicate collision, corrupted archive, invalid path, or unresolved conflict.
- Publisher/release identity has adequate authoritative evidence, or a user-approved persistent mapping.
- Metadata rewrite and destination plan pass dry-run validation.

The matching response must include candidate list, raw score, calibrated confidence (or `null`), evidence by feature, conflicts, source URLs, version of scoring policy, and explanation. Threshold is **configurable but defaults to 0.95**, and lowering it is an explicit admin action with warnings. Never silently treat `95% text match` as `95% certainty`.

**Review UX:** side-by-side candidates, local thumbnail, title/number/edition/ISBN, publisher source links, confidence, source disagreements, and buttons for `Approve`, `Choose another`, `Search manually`, `Edit fields`, `Ignore`, `Quarantine`, `Retry`. Approval is persisted as a mapping for future similar files with auditable provenance. Manual edits may lock fields. Bulk approvals must show changed file counts and require confirmation.

**Essential fixture cases:** same title from different publishers; English vs Japanese edition; omnibus vs single; `Vol. 01`, `v1`, `001`, `Vol 1.5`; `One Piece 01.cbz`; `Series (2025) v02`; `Series Deluxe Edition 1`; variant covers; two ISBNs; different series with similar English names; one-shot without volume number; standalone volume vs chapter collection; missing/invalid ComicInfo; misleading filename; mismatched ISBN; duplicate copies. Include false-positive regression cases.

## 8. Metadata writeback to CBZ

Use **`ComicInfo.xml` at the CBZ root** as the primary interoperability target, validated against a stable supported [Anansi ComicInfo](https://github.com/anansi-project/comicinfo) schema version. Preserve unrelated/unknown XML fields where safe and possible. Provide `Manga=YesAndRightToLeft` for confirmed Japanese right-to-left manga, not as a universal default (some English-language comics read left-to-right). Respect user's chosen reading-direction override.

Suggested mappings, constrained to fields supported by the **chosen schema version**:

| Internal metadata | ComicInfo field / handling |
|---|---|
| English series title | `Series` |
| Volume / issue identifier | `Number` (use explicit string; no lossy numeric cast) |
| Book/edition subheading | `Title` |
| Publisher | `Publisher` |
| Release date | `Year`, `Month`, `Day` **only from the selected appropriate release date**, omit unknown date components |
| Story summary | `Summary` |
| Writers/artists | `Writer`, `Penciller`, `Inker` where meaningful |
| Genres/tags | `Genre`, `Tags` |
| Manga reading order | `Manga` |
| External references | Schema-supported `Web` and/or safely namespaced/structured provenance sidecar in app DB |

Not all tools support ISBN, edition identifiers or multiple external IDs in ComicInfo; **do not invent XML elements**. Keep those in PostgreSQL and optionally an application-owned metadata manifest, subject to compatibility testing. Existing user-entered fields remain unless a configured merge policy explicitly permits replacement; show a per-field diff before manual writeback. Do not rewrite CBZ on every catalog refresh unless the user opts in.

**Round-trip invariant:** image bytes and sequence preserved; valid XML; no unrelated files lost; original archived/recoverable; Komga can read major mapped fields. Include tests with empty, non-ASCII, existing XML and large CBZs. Atomic copy-on-write only; never edit the ZIP in place.

## 9. Release tracking and ownership logic

**Early release calendar requirement (Phase 2):** The calendar must be fully usable *before* the CBZ scanner, matching engine or importer exists. Users should be able to browse publisher releases, search/filter by date/publisher/series/format, follow series, inspect official source links and manually record that they own an English edition/volume. Manual ownership entries must persist independently of files and be distinguished from verified scanned-file ownership. Later library scanning must reconcile these manual claims non-destructively, surface discrepancies for confirmation, and never silently discard manual changes. Volume status can be `manual-owned`, `file-verified-owned`, `not-owned`, `upcoming`, or `unknown` until reconciliation is complete.

- Users can **follow** a series without possessing a file.
- Track announced, scheduled, released, delayed, cancelled/withdrawn and unknown status, with publisher-dependent evidence and history.
- Display `owned / published-and-missing / upcoming / not-yet-announced / ignored / ambiguous` at **edition level**.
- Don't assume next English volume exists just because the Japanese volume exists. Don't assume series completion from gaps. Do not count upcoming volumes as missing.
- Per-series **owned edition preference** (print/digital/any; singles/omnibus) drives missing-volume calculations; avoid double counting omnibus overlap and singleton equivalents.
- Date corrections maintain history and optionally generate notifications; don't treat a previously announced future release as actually shipped without explicit evidence.
- Build upcoming timeline (7/30/90 days), publisher filter, library completion metrics, latest scan and missing-volume report; notifications can start in-app, webhooks/email later.

## 10. UI requirements

**Navigation:** Dashboard, Library, Series, Release Calendar, Missing, Incoming/Review Queue, Jobs, Sources, Settings.

- **Dashboard:** totals, verified owned files/releases, missing published English volumes, upcoming 30-day releases, unresolved review count, current jobs and provider health.
- **Library:** search/filter/sort by title, publisher, edition, ownership, missing, last scan; virtualized/paginated large lists.
- **Series detail:** cover/summary, work and English licensed publication identity, alternate titles, linked providers, official source URLs; volumes grouped by edition; date claims and owned file paths; manually link/unlink and refresh.
- **Release calendar (Phase 2 deliverable):** agenda/month view, upcoming and past dates, publisher and format filters, title search, print/digital distinction, source attribution, date change indicator, subscribe/follow controls, manual owned/not-owned toggle per edition-volume, and direct links to authoritative publisher pages. Must function with no CBZ directories configured.
- **Review queue:** actionable evidence, candidate comparison, file path/thumbnail, preview of metadata diff and destination path; keyboard shortcuts optional.
- **Jobs:** scan/ingest/metadata task progress, successes, failures, retries, rate-limit state; export logs with secrets redacted.
- **Settings:** roots, mappings, templates, provider toggles, credentials, schedules, 0.95 decision threshold, merge policies, dry-run/retention, backups and integrations.

Accessibility: clear status text in addition to colors; responsive desktop/tablet UI; semantic labels. Search should handle punctuation, diacritics, romanizations, aliases and typical Japanese title word order differences where safely supported.

## 11. Data model (minimum tables)

Use UUID PKs and migrations. Suggested schema:

- `works(id, original_title, original_language, media_type, created_at, updated_at)`
- `work_aliases(id, work_id, title, language, kind, normalized_title)`
- `publication_series(id, work_id, english_title, publisher_id, imprint_id, market, language, status, metadata_updated_at)`
- `publishers(id, name, website, normalized_name)`
- `editions(id, publication_series_id, edition_type, format, language, edition_label, ownership_policy)`
- `releases(id, edition_id, number_label, number_sort, number_start, number_end, title, isbn13, status, canonical_date, date_precision, date_kind, cover_url)`
- `release_dates(id, release_id, date, precision, kind, source_claim_id, first_seen_at, last_seen_at)`
- `external_ids(id, entity_type, entity_id, provider, external_id, source_url, unique(provider, entity_type, external_id))`
- `metadata_claims(id, entity_type, entity_id, field, value_json, provider, source_url, fetched_at, observed_at, evidence_hash, quality_rank)`
- `field_overrides(id, entity_type, entity_id, field, value_json, locked, updated_by, updated_at)`
- `library_roots(id, label, host_path, mapped_path, read_only, enabled, last_successful_scan_at)`
- `library_files(id, root_id, relative_path, size_bytes, mtime_ns, sha256, page_count, archive_status, last_seen_scan_id, missing_since, created_at)`
- `file_matches(id, file_id, release_id, status, raw_score, calibrated_confidence, evidence_json, policy_version, approved_by, approved_at)`
- `review_items(id, file_id, job_id, reason, candidates_json, status, resolved_at, resolution_json)`
- `import_jobs(id, source_path, stage_path, destination_path, state, attempts, manifest_json, error_code, timestamps...)`
- `scan_jobs(id, root_id, checkpoint_json, status, counters_json, started_at, completed_at)`
- `provider_runs(id, provider, status, started_at, completed_at, pages_read, changes_count, error_code)`
- `audit_events(id, actor, action, entity_type, entity_id, before_json, after_json, created_at)`

Implement unique constraints intentionally: e.g. `(root_id, relative_path)` for file path, and no global `unique(series_title, volume)` because formats/editions differ. ISBN validation uses 13-digit check digit but **ISBN may be absent, reused in source errors, or correspond to an omnibus**. Index normalized aliases (trigram or full text), release dates, file hashes, job states. Use DB transactions for catalogs/approvals and outbox-style events for filesystem commits.

## 12. HTTP API (minimum contract)

Version APIs under `/api/v1`; OpenAPI documentation, runtime validation, stable error codes, pagination and idempotency keys for mutation endpoints.

```text
GET    /health/live
GET    /health/ready
GET    /api/v1/dashboard
GET    /api/v1/series?query=&publisher=&status=&cursor=
POST   /api/v1/series/follow
GET    /api/v1/series/:id
PATCH  /api/v1/series/:id/overrides
POST   /api/v1/series/:id/refresh
GET    /api/v1/releases?from=&to=&publisher=&format=
GET    /api/v1/library/files?status=&cursor=
POST   /api/v1/library/scans           # start full/incremental/dry-run
GET    /api/v1/library/scans/:id
GET    /api/v1/inbox/jobs?status=&cursor=
POST   /api/v1/inbox/reconcile
GET    /api/v1/reviews?status=open&cursor=
GET    /api/v1/reviews/:id
POST   /api/v1/reviews/:id/approve
POST   /api/v1/reviews/:id/reject
POST   /api/v1/reviews/:id/ignore
POST   /api/v1/reviews/:id/retry
GET    /api/v1/providers/status
POST   /api/v1/providers/:id/sync
GET    /api/v1/jobs/:id
GET    /api/v1/settings
PATCH  /api/v1/settings
```

Requests to approve/import must include an idempotency key and a current review/job revision token to prevent double-commit and stale approval. Server enforces allowlisted paths and authentication; frontend validation is insufficient.

## 13. Security, reliability and performance

- Single-user local admin auth for MVP (or existing app's auth), secure session cookies, CSRF protection for cookie-based mutations, basic rate limiting. Support LAN/reverse proxy deployment; never assume NAS is unreachable from the internet.
- Provider keys stored in environment/secret store or encrypted at rest; never log credentials. SSRF defenses: provider URLs/hosts allowlisted; redirects checked; arbitrary user-submitted URL fetches prohibited by default.
- XML: reject DTD/external entities/XXE; ZIP: zip bombs and traversal. File operations run under unprivileged UID/GID; no `chmod -R` or recursive deletes.
- Separate CPU- and disk-intensive scan queues from network crawl queues. Configurable concurrency, I/O throttle, maintenance windows and retry policies; avoid thrashing Unraid parity disks and network shares.
- Persist job state; restart-safe retries; dead-letter failures; metrics for scan speed, provider freshness, matching decisions, false-positive rate, incomplete imports and job age.
- Log structured events, with sanitized file paths in support exports if requested. Back up PostgreSQL, configuration and manually approved mappings separately from manga archives.
- Always include **dry-run** and a recoverable source/original for file mutation. Detect read-only filesystem and degrade to scan-only mode.
- No remote telemetry by default. External requests limited to configured bibliographic sources.

## 14. Suggested repository structure

```text
apps/
  web/                         # Next.js UI
  api/                         # HTTP API
  worker/                      # Queued collection/scan/import jobs
packages/
  domain/                      # Entities, invariants, matching decision policy
  db/                          # Schema, migrations, repositories
  providers/                   # Kodansha/VIZ/SevenSeas/ComicVine adapters
  scanner/                     # File discovery, archive validation, metadata reading
  importer/                    # Ingest state machine, atomic writer
  comicinfo/                   # Schema-safe read/merge/write
  matching/                    # Candidate ranking and confidence calibration
  shared/                      # Types, validation, logging, config
fixtures/
  cbz/                          # Synthetic tiny CBZs (no copyrighted pages)
  providers/                    # Permitted/synthetic provider HTML/JSON fixtures
docs/
  architecture.md
  data-model.md
  provider-policies.md
  matching-calibration.md
  recovery-runbook.md
  api.openapi.yaml
docker-compose.yml
.env.example
```

## 15. Agent work packages and order of execution

Agents should work in bounded packages with defined inputs, outputs and tests. **Never work on shared code files in parallel without ownership assignment.** Open a PR per package, record decision logs and validation commands.

| Package | Dependencies | Deliverable and completion criteria |
|---|---|---|
| `MANGA-001` Foundation | None | Monorepo or existing-project integration, Compose, Postgres/Redis, config, CI, health endpoints, sample env, README |
| `MANGA-002` Domain/DB | 001 | Models + migrations + validation + field provenance + seeded fixture catalog; constraint tests |
| `MANGA-003` ComicInfo/CBZ | 001 | Safe ZIP inspector and schema-compatible XML merge/write with byte-preservation and malicious ZIP tests |
| `MANGA-004` Library Scanner | 002,003 | Incremental multi-root scanner, checksums/dedup, offline-root protection, 100k synthetic record load test |
| `MANGA-005` Provider Framework | 001,002 | Adapter contract, cache, throttling, rate limits, provider health, test harness |
| `MANGA-006` English Publisher Sources | 005 | Kodansha/VIZ/Seven Seas adapters, calendar/product parsing, pagination, fixture tests and ToS/robots review |
| `MANGA-006A` Release Calendar MVP | 002,005,006 | **Phase 2 standalone milestone:** working browser calendar/agenda, series search and follow, publisher/date/format filters, official links, manual owned/not-owned tracking, last-sync timestamps, graceful source outages and E2E tests; **no scanner/import dependency** |
| `MANGA-007` ComicVine/Secondary | 005 | Key-based ComicVine adapter, optional secondary providers, consistent provenance; throttling tests |
| `MANGA-008` Matching | 002,004,006 | Candidate ranking, hard gates, evidence API, calibration framework, no fuzzy auto-import until calibrated |
| `MANGA-009` Import Engine | 003,004,008 | Inbox watcher/reconciliation, resilient state machine, atomic writer, collision policies and recovery tests |
| `MANGA-010` Remaining Web UI | 002,004,008,006A | Library-aware dashboard/catalog/missing, import reviews and admin pages; extend—not recreate—the Phase 2 calendar, accessible E2E tests |
| `MANGA-011` End-to-End and Hardening | All | Full acceptance suite, real NAS dry-run, recovery drill, benchmarks, security review and production docs |
| `MANGA-012` Future Extensions | 011 | Optional Komga refresh, additional publishers, release alerts/webhooks, improved matching feedback |

### Required phased releases

**Phase 1 — Standalone foundation:** `MANGA-001`, `MANGA-002`, `MANGA-005`. Deliver running app shell, PostgreSQL schema, source framework and a seeded catalog. No dependency on abandoned ComicApp.

**Phase 2 — English release calendar FIRST:** `MANGA-006`, `MANGA-006A` (then optional enrichment from `MANGA-007` as time permits). **Ship a genuinely working calendar**, including release-date ingestion, following titles and manual ownership checkmarks. The user will visually compare their CBZ collection against calendar entries while scanning is developed. Do not defer this UI to `MANGA-010` and do not block Phase 2 on files, ComicInfo or the 95% matching algorithm.

**Phase 3 — Library intelligence and importing:** `MANGA-003`, `MANGA-004`, `MANGA-008`, `MANGA-009`, `MANGA-010`. Connect actual CBZ presence to previously tracked releases, and preserve distinct manually declared vs verified ownership states. Queue matches below calibrated 95% for review.

**Phase 4 — Production hardening and extensions:** `MANGA-011`, optional `MANGA-012`. Test NAS-scale rescans, crash recovery, archive integrity and end-to-end workflows.

**Phase 2 release gate:** From a fresh installation with *zero* library paths and *zero* imported CBZs, an admin can refresh available publisher data, open an English release calendar, select an edition, follow its series, mark a volume manually owned, restart the application and see the persisted choice. The interface differentiates print/digital and forthcoming/past dates; each entry shows its publisher source. If a provider cannot be accessed legally or reliably, the UI clearly marks the feed unavailable without fabricating events; manually maintained entries remain usable.

### Agent execution rules

1. For every package: produce short design note, bounded change list, unit tests, integration tests, migration impact, operational implications and rollback plan.
2. Define module exports/contracts before splitting work across agents. Use synthetic files and provider fixtures for tests.
3. Do **not** call a task “done” if tests are missing or endpoints are placeholders; explicitly tag blocked external dependencies.
4. No bulk rewrite or auto-moving existing library until `MANGA-011` passes and user explicitly enables the feature.
5. Preserve versioned schemas, migration discipline and backward compatibility. Run formatter, typecheck, lint, tests and build in CI.
6. Add `docs/KNOWN_LIMITATIONS.md` tracking parsing uncertainty, missing dates, legal/rate-policy constraints, unsupported archive types and confidence calibration status.
7. Each agent final report must include: changed files, tests run, evidence of pass/fail, unresolved risks, and next package readiness.

## 16. Definition of done / measurable acceptance tests

**Metadata and release quality**

- [ ] For each P0 publisher, fixture tests ingest a series with 2+ English volumes, a date, an official URL, and edition/format when available.
- [ ] Print and digital editions with different dates remain separate; a Japanese release never creates an English missing-volume record.
- [ ] Provider outage, markup change, 429 or authentication error does not corrupt local catalog or stall unrelated jobs.
- [ ] Conflicting date and ISBN claims remain auditable; source URLs and timestamps visible.

**Library scan**

- [ ] Scan 100,000 synthetic file records via a reproducible benchmark without unbounded memory growth; document benchmark environment and completion time (no invented speed SLA).
- [ ] Unchanged files skip unnecessary deep hash/archive reads; additions, renames and changes reconcile correctly.
- [ ] Unavailable NAS path never marks files deleted; restore/rescan recovers state.
- [ ] Corrupt archives, duplicate SHA-256, non-ASCII paths and existing ComicInfo handled safely.

**Matching**

- [ ] Every sub-0.95, uncalibrated or hard-gate-violating match enters review; no auto-import.
- [ ] Show top candidates, scores, confidence and evidence; manual selection and locks persist across refresh.
- [ ] Calibrated 0.95 threshold requires documented held-out evaluation and error analysis; report false-acceptance rate with a confidence interval, especially for ambiguous/omnibus cases. If evidence is insufficient, leave auto-approval disabled.

**Import safety**

- [ ] Normal import writes valid ComicInfo, verifies CBZ and moves a verified file to target with correct edition, without changing page data.
- [ ] Existing destination, duplicate name, out-of-space, permission failure, process termination mid-copy and broken network mount all recover without data loss or overwrite.
- [ ] Crash/restart never produces two committed imports from the same idempotency key.
- [ ] Holding source is retained according to configured non-destructive policy; full file-action audit trail exists.
- [ ] Komga successfully reads relevant ComicInfo fields from at least one generated fixture (or document verified manual test if no automated Komga harness).

**Product experience**

- [ ] **Phase 2 independent milestone:** calendar browsing, publisher/format/date filters, series follow, manual owned checkmarks, publisher URL and date provenance all work without scanning or importing any CBZ.
- [ ] Manual ownership flags survive refresh and restart and remain distinguishable from later file-verified ownership; scanner reconciles conflicts via confirmation, not silent overwrite.

- [ ] New user can configure paths/ComicVine key, run dry scan, review ambiguities, approve a file, import it, and see owned/missing/upcoming status without using the command line.
- [ ] User can follow a series not yet in library, distinguish future English volumes from missing released volumes, and inspect data provenance.
- [ ] Docker Compose starts from documented sample config using non-root file permissions; backups/recovery described and tested.

## 17. Deployment example (paths are examples, not defaults)

```yaml
services:
  web:
    # Build from repository; tag immutable version in deployment
    build: { context: ., dockerfile: apps/web/Dockerfile }
    ports: ["3000:3000"]
    environment:
      API_BASE_URL: http://api:3001
    depends_on: [api]
  api:
    build: { context: ., dockerfile: apps/api/Dockerfile }
    env_file: .env
    volumes:
      - /mnt/user/Manga:/library:ro
      - /mnt/user/Manga-Incoming:/incoming:rw
      - /mnt/user/Manga-Processed:/output:rw
      - /mnt/cache/appdata/manga-tracker/staging:/staging:rw
    depends_on: [postgres, redis]
  worker:
    build: { context: ., dockerfile: apps/worker/Dockerfile }
    env_file: .env
    volumes:
      - /mnt/user/Manga:/library:ro
      - /mnt/user/Manga-Incoming:/incoming:rw
      - /mnt/user/Manga-Processed:/output:rw
      - /mnt/cache/appdata/manga-tracker/staging:/staging:rw
    depends_on: [postgres, redis]
  postgres:
    image: postgres:17
    environment:
      POSTGRES_DB: manga_tracker
      POSTGRES_USER: manga_tracker
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set in .env}
    volumes: ["postgres_data:/var/lib/postgresql/data"]
  redis:
    image: redis:7-alpine
    volumes: ["redis_data:/data"]
volumes:
  postgres_data:
  redis_data:
```

**Deployment caution:** `/output` and `/library` are separate above; the admin must deliberately define how imported files become part of the scanned library (e.g. scan an output root or move to a writable target library mount). Do not silently change a read-only library to write-enabled. Ensure `/staging` and final output use the same filesystem to enable atomic rename, otherwise implement and test cross-filesystem safe commits. The compose snippet is illustrative and requires image builds, DB migration and security configuration before production use.

## 18. Initial implementation decisions still configurable

Defaults: English US market; volume-level tracking rather than chapter-level; CBZ-only importer; single admin; PostgreSQL/Redis; official publisher dates preferred; 95% calibrated confidence threshold; unverified matches reviewed; existing library scanned read-only; original inbox preserved; no destructive actions; 24-hour provider cache unless source-specific policy overrides; publisher schedules refreshed daily with rate limits; scan nightly with incremental event checks (adjust for NAS workload).

Agents must expose these assumptions in Settings/config; changing English market, chapter tracking, edition coverage or destination path should not require replacing the database model.

## 19. Suggested agent kickoff prompt

> Implement the Manga Tracker application defined in `MANGA_TRACKER_AGENT_SPEC.md`. Create a brand-new repository; the old ComicApp is abandoned and not part of this build. Start with `MANGA-001`, `MANGA-002`, and `MANGA-005`, then implement publisher sources `MANGA-006` and the **standalone Phase 2 release calendar `MANGA-006A`** before building the CBZ scanner or importer. Demonstrate a functioning publisher release calendar with followed series and persisted manual ownership markers before proceeding to `MANGA-003`, `MANGA-004`, `MANGA-008`, `MANGA-009` and `MANGA-010`. Use fixture-driven provider adapters, treat English edition identity and data provenance as strict invariants, and never enable fuzzy auto-import until 0.95 confidence is demonstrably calibrated. For every completed package report changed files, tests, risks, and the next unblocked tasks. Do not bypass publisher access restrictions or destructively modify manga files.

## 20. References and verification pointers

The following are **technical starting points**, not guarantees of long-term scraper/API access. Recheck before implementing or deploying collectors.

- [Kodansha release calendar](https://kodansha.us/calendar/?type=manga)
- [VIZ release calendar](https://www.viz.com/calendar/2026/11)
- [Seven Seas release dates](https://sevenseasentertainment.com/release-dates/)
- [Yen Press release calendar](https://yenpress.com/calendar)
- [ComicVine API information](https://comicvine.gamespot.com/api/)
- [MangaUpdates API documentation](https://mangaupdates.apidocumentation.com/)
- [Anansi ComicInfo schema repository](https://github.com/anansi-project/comicinfo)
- [Comicbox metadata format documentation](https://comicbox.readthedocs.io/)

---

**Highest-priority engineering outcome:** accurate English edition cataloging, safe reversible CBZ processing, and no silent false-positive metadata assignment. Feature breadth is secondary to correctness and file safety.
