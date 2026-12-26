# Development handoff
## 2026-11-22 • Phase 1 / MANGA-001a
Read the complete v1.1 contract and initial execution brief. Inspected clean main at 034d819. Docker engine responded with 29.7.2 and Compose v5.4.0. Host Node is 22.18.0; containers target 24. Created project instructions, architecture and phased plan. Git already initialized. Next increment is the isolated runtime, database and dashboard. Phase gates remain open. No library mounts or production changes.

## Phase 1 gate  -  MANGA-001, 002, 005
Implemented the npm workspace, private Compose stack, authenticated Next/Fastify dashboard, OpenAPI, versioned transactional migrations, optional synthetic seed, session storage, durable BullMQ health job, typed release candidates and bounded conditional HTTP cache/robots transport. Used parameterized PostgreSQL directly for transaction control and node:test for integration with Node 24.
Verified docker compose up -d --build --wait, all five long-running services healthy, migration service exited successfully. Signed-in dashboard returned 200 and zero fresh-install counts. Job history returned completed. npm run check passed and npm test passed 4/4. Isolated PostgreSQL integration passed 1/1 for repeat migration, concurrent sync, edition separation, history, manual state and constraints.
Operational rollback: stop app services, retain volumes and restore a database backup to a separate instance before switching versions. No CBZ mounts. Next task MANGA-006/006A. VIZ terms require prior written consent for site indexing. No VIZ collector activated.

## Phase 2 / MANGA-006 and 006A • Publisher sync and tracking
Implemented separate Seven Seas and Kodansha parsers, source policies, daily jobs, manual refresh, polling status, conditional caching and bounded retries. Seven Seas upcoming and archive feeds supplied real English editions. Kodansha's deployed request returned HTTP 403. VIZ requires written permission for indexing. Optional sources remain unavailable. Access failures are isolated to their jobs.
Added month/week/agenda views, dated source links, discovery/change filters, publisher and format filters, release/series details, follow state, per-format/edition missing calculations, manual catalog and ownership. Application access uses PostgreSQL-backed sessions and same-origin checks. The deployed stack has no CBZ paths.
Verified the live archive sync and observed conflicting manga/novel classification. Excluded contradictory rows from the calendar, preserving the source observations, foreign keys and any manual data. The catalog query returned 705 visible releases across 376 series. A new API integration test caught a grouping error in series search through the filtered catalog view. Corrected the query and reran both database/API integration tests successfully.
Verified sign-in, search, source/format filters, calendar navigation, following, ownership, reload, provenance, series search, anonymous access and CSRF rejection in installed Edge through Playwright. Marked an untracked development release owned, followed its series, recreated all six Compose containers with existing named volumes, verified persistence, and restored both tracking choices.
Changes include additive schema views, follow preferences and a persistent publisher backoff table. Operational rollback uses retained volumes and a separately restored database if moving to an older schema. No user files were mounted.

## Phase 2 acceptance • MANGA-005, 006, 006A and optional 007
Shared provider, API and UI contracts were agreed before assigning separate adapter, frontend, test and independent review work. The independent reviewer accepted the foundation and supported source integrations and identified three calendar/data defects. The fixes preserve canonical metadata and manual ownership when a product identifier conflicts, separate citations from manual identifiers, and keep tentative or non-publication dates out of exact-day publication views. A later matching publication claim can supersede a preorder. Conflicts, date precision and prior observations are visible in volume details. Search now handles accents, punctuation and reordered query words.

Implemented optional VIZ US distributor ONIX 2.1 reading from an explicitly mounted read-only file. Added validation, size limits, artifact fingerprints and a two-delivery regression for withdrawal notices. A withdrawal stops ingestion for reconciliation. Direct VIZ website collection is disabled. Optional Comic Vine search supports attributed links selected by an admin. An authorized key stays server-side. Independent review passed for both adapters' documented scope and the worker retry/restart test.

Verification on November 22, 2026:
- npm run check and production Docker build passed. npm test passed 19/19.
- PostgreSQL/API/BullMQ integration passed 3/3 inside the built image with isolated schemas and a unique queue. Verified transactional identity protection, date-kind promotion, partial-date filtering, source-link persistence, a replacement worker completing a delayed retry, terminal HTTP 403 and preserved manual tracking.
- Playwright on Edge passed 4/4 against the rebuilt app. The end-to-end case used the live catalog; three browser cases isolated publisher outages, manual retry, ambiguous dates, pagination and leap-day navigation.
- docker compose up -d --build --wait passed. The worker's final Seven Seas refresh completed in one attempt and checked 705 visible editions. The dashboard returned 376 series, 705 releases and 81 upcoming in 30 days. Follow/ownership persistence across container recreation was independently exercised earlier in this session. Test tracking choices were restored.
- The VIZ Compose overlay passed config validation. No licensed delivery or Comic Vine credential was supplied for real upstream verification. The deployed Kodansha collector received HTTP 403; independent parsing of a previously captured public response produced 148 edition candidates. Those candidates were not loaded into the live catalog.

Current milestone: Phase 1 and the standalone Phase 2 calendar acceptance workflow are verified. Source coverage exceptions above remain open. Phase 3 file automation is outside this session's requested scope. The next source-validation task is a permitted live Kodansha or licensed distributor delivery, followed by authenticated Comic Vine verification when a key is available. Deployment and test commands are in README.md. GitHub PR creation requires an authenticated PR client.

## GitHub pull-request handoff

Verified GitHub CLI authentication, the default branch (`main`), and the open feature PR. The project now uses `gh` for PR creation and updates, verifies the pushed commit, and requires explicit owner approval before merging. The calendar branch passed its GitHub Actions push workflow at `5c89e8e`. The remaining step is owner review of [PR #1](https://github.com/jlicata89/manga-tracker/pull/1).

## PR #1 independent review corrections

Retrieved the review, inline comments, issue comments and thread state through paginated GitHub CLI REST and GraphQL requests. At reviewed head `1e3654d`, GitHub showed a single `COMMENTED` review recommending changes, six unresolved threads and no subsequent comments. All six defects reproduced on the prior implementation.

|Severity|Original review location|Verified correction and regression|
|---|---|---|
|BLOCKER|packages/db/catalog.ts lines 123–124|A later, disjoint publication estimate replaces the contradicted date and records both precisions. PostgreSQL tests cover overlapping periods, disjoint month/year estimates and stale replay.|
|IMPORTANT|apps/web/app/components.tsx lines 279–282|Both preference selectors share a save lock until fresh series data arrives. Playwright delays the PUT and subsequent GET, retries a failed save and checks the final combined payload.|
|IMPORTANT|apps/web/app/page.tsx line 79|A logout response of 401 returns the open tab to sign-in. Playwright checks a retryable 503 followed by expiry.|
|IMPORTANT|packages/db/catalog.ts lines 118–124|Preorder and announcement dates remain in claims when a publication has no date. PostgreSQL checks kind, status, claims and eventual publication-date assignment.|
|IMPORTANT|packages/providers/index.ts line 5|The shared ISBN validator checks the book prefix and checksum. Unit, parser and authenticated API regressions cover invalid retail codes, both valid prefixes and a legacy barcode corrected on refresh.|
|IMPORTANT|packages/providers/publishers.ts line 117|Seven Seas parser v3 groups numbered ebook titles with either observed volume slug form while preserving display title and product identity. Parser and worker/database tests cover grouping, existing release IDs, follows, manual tracking and subsequent volumes.|

Independent implementation review identified two upgrade cases. Refresh now permits a valid ISBN to replace a previously accepted retail barcode. For a legacy ebook assigned to its own series, sync preserves the release and tracking, records the new grouping in claims and warns that the series needs reconciliation. A read-only inspection of the local catalog found zero visible manga in that legacy group and zero ISBNs outside the accepted prefixes. A second reviewer checked the resulting changes. This increment requires no schema or data migration.

Verification used a separate Compose project, `manga-review-pr1`, with isolated storage, a synthetic release, and publisher jobs disabled. The first browser regression run also matched Next.js's route announcer. Scoping the alert assertions exposed the actual unlocked controls and failed expiry transition on the old build. Both new database cases and the two provider cases failed against the prior code as expected.

- `npm run check` passed TypeScript, ESLint and Prettier. `npm test` passed 20/20.
- `docker compose up -d --build --wait` built the production images and brought the isolated stack to healthy status.
- `node --import tsx --test tests/database.integration.ts tests/calendar-api.integration.ts tests/job.integration.ts` passed 6/6 in the service image using PostgreSQL 17 and Redis.
- `node node_modules/@playwright/test/cli.js test` passed 6/6 on installed Edge against the rebuilt stack.
- `node tests/restart.integration.mjs mark`, `docker compose up -d --force-recreate --wait` and `node tests/restart.integration.mjs verify` confirmed ownership and follows survived container recreation and restored the fixture.

Next step is the configured Copilot re-review of the pushed head and subsequent owner review.

## PR #1 second Copilot review

GitHub CLI returned two `COMMENTED` reviews. The second review, on `f5248d6`, listed the previous six findings as resolved. It reported two new inline findings and three additional findings in the review body. The two new threads each contained one comment. A second read before push found no further reviews, replies or PR conversation comments.

|Disposition|Reviewed location|Correction and regression|
|---|---|---|
|BLOCKER|packages/db/catalog.ts:107|Resolve the provider/product/format under a transaction lock before creating an edition. Record changed edition and series claims against the same release. Database tests exercise changed labels, racing series keys, tracking, history, distinct formats/sources and pre-existing duplicates.|
|IMPORTANT|packages/db/catalog.ts:166|An undated publication can supersede an undated announcement. A later dated preorder remains evidence and preserves the canonical publication status. The PostgreSQL test checks the entire sequence and all three kinds in claim history.|
|IMPORTANT|apps/worker/health.ts:5|The existing probe now reads results produced by a dedicated health consumer. An integration test holds a publisher job active past three health intervals, then invokes the production probe.|
|IMPORTANT|apps/worker/process.ts:11|The health consumer trims terminal health history to the latest 100 records. A regression seeds old successes, failures, a running check and a publisher result, then verifies which records survive.|
|IMPORTANT|packages/providers/transport.ts:76|The transport exposes the retry deadline and the worker delays the same BullMQ job without consuming an attempt for a cooldown check. Tests cover a persisted ten-minute deadline and actual queue recovery on the last available attempt with a short test deadline.|

All four new catalog regression cases failed against the previous image. Independent implementation review confirmed the locking, source/format separation, date-kind rules, installed BullMQ delay behavior, queue migration and retention scope. Migration `008_release_product_lookup.sql` adds a lookup index. Existing ambiguous releases remain intact for reconciliation and a publisher sync skips the ambiguous product with a warning. A read-only query of the local catalog found zero duplicate provider/product/format groups. Restoring an older worker requires stopping the new worker before recreating the old scheduler.

Verification ran on the isolated `manga-review-pr1` Compose project with publisher jobs disabled. `npm run check`, `npm test` (20/20) and the production image build with `docker compose up -d --build --wait` passed. `node --import tsx --test tests/database.integration.ts tests/calendar-api.integration.ts tests/job.integration.ts tests/worker-health.integration.ts` passed 12/12 with PostgreSQL and Redis. The new integration suite is included in CI. `node node_modules/@playwright/test/cli.js test` passed 6/6 in Edge against the seeded stack.

The restart check (`node tests/restart.integration.mjs mark`, `docker compose up -d --force-recreate --wait`, then `node tests/restart.integration.mjs verify`) confirmed that follow and ownership choices survived and restored the fixture. The next external step is automatic Copilot re-review on PR #1.

## PR #1 third Copilot review

On November 23, read all three review bodies, inline comments, replies and thread states with authenticated GitHub CLI REST and GraphQL calls. At reviewed head `3e05dcf` there were eight resolved inline threads from earlier rounds, one open inline thread and three additional findings in the latest review body. A second read verified the review bodies and thread counts were unchanged and the PR conversation contained no later comments.

|Disposition|Reviewed location|Correction and regression|
|---|---|---|
|BLOCKER|packages/db/catalog.ts:192|An undated publication supersedes a dated preorder with its own kind, date and precision. A PostgreSQL regression checks that the old preorder date stays in claims and that a later preorder leaves the publication intact.|
|IMPORTANT|packages/db/catalog.ts:160|An identity conflict advances the last observation time within its evidence transaction. A test sends T1, T3 and then T2 within one millisecond, checking canonical values and ownership. Migration 009 advances historical timestamps where conflict evidence is newer. A migration regression verifies that a second application preserves a later accepted timestamp.|
|IMPORTANT|apps/worker/sync.ts:41–43|Completed job details preserve every reconciliation warning. A worker regression creates two ambiguous identifiers and reads the full message from PostgreSQL after BullMQ completion.|
|IMPORTANT|apps/api/routes.ts:223|Catalog and Comic Vine endpoints publish request and response schemas in the authenticated OpenAPI document. The API regression reads the actual document and checks manual creation, pagination, path parameters, nullable values, link selection and removal, and error responses.|

All four regressions failed on the previous service image. Independent implementation review confirmed the corrections and identified a Comic Vine URL restriction that needed a written description in the generated contract. The final contract includes that restriction. Migration `009_conflict_last_seen.sql` uses the latest recorded conflict for each release as a lower bound on its observation time. It updates only that timestamp. Historical publication dates still depend on authoritative publisher observations.

Verification used a separate Compose project with publisher jobs disabled. `npm run check` passed TypeScript, ESLint and Prettier. `npm test` passed 20/20. The production images built with `docker compose up -d --build --wait`. The PostgreSQL/API/BullMQ suites passed 17/17 with `node --import tsx --test tests/database.integration.ts tests/calendar-api.integration.ts tests/job.integration.ts tests/worker-health.integration.ts`.

Against the seeded final build, `node node_modules/@playwright/test/cli.js test` passed 6/6 in Edge. The restart test marked an edition owned and followed, recreated all containers with `docker compose up -d --force-recreate --wait`, verified persistence and restored the fixture. The next external step is the configured automatic re-review on PR #1.

## PR #1 fourth Copilot review

Authenticated GitHub CLI reads of all four review bodies, inline comments, replies and thread states found three open findings on `714f4e6` and nine resolved threads from earlier reviews. The fourth review's summary highlighted the date-history defect. A second read before commit confirmed the review bodies, comments and thread states matched the first read. The PR conversation had no additional comments.

| Disposition | Reviewed location | Correction and regression |
|---|---|---|
| IMPORTANT | [packages/db/catalog.ts, lines 213–215](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4666327543) | Compare the canonical date and precision before and after ingestion, including null. The API regression verifies clearing and assigning a date, changed activity while undated, an empty initial history, duplicate observations and both nullable dates in OpenAPI. |
| FALSE POSITIVE | [packages/providers/additional/viz-onix.ts, line 141](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4666327603) | The parser already reads the reference and short tags specified for the classification code inside MainSubject. Fixtures exercise both forms and the proposed b192 tag. See [EDItEUR ONIX 2.1.4, PR.13.7](https://home.bic-media.com/onix_info/2-1-4/ONIX_for_Books_Format_Specification_2.1.4.html). |
| IMPORTANT | [tests/calendar.e2e.ts, lines 82–89](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4666327683) | Calendar teardown attempts both restorations and reports each failed HTTP status or transport error alongside any earlier test failure. Playwright covers two simultaneous HTTP failures and a rejected ownership request with successful follow restoration. |

The date-history and OpenAPI assertions both failed against the previous service image. Migration `010_nullable_date_history.sql` permits a null destination date in history. Existing rows retain their values. Transitions omitted before upgrade cannot be reconstructed reliably from the available claims. An independent read-only implementation review traced the storage, API, UI and teardown paths and confirmed all three dispositions.

Verification used the isolated `manga-review-pr1` Compose project with publisher jobs disabled. `npm run check` passed TypeScript, ESLint and Prettier. `npm test` passed 21/21. `docker compose up -d --build --wait` built the production images and all services reached readiness. `node --import tsx --test tests/database.integration.ts tests/calendar-api.integration.ts tests/job.integration.ts tests/worker-health.integration.ts` passed 18/18. After `npm run seed`, `node node_modules/@playwright/test/cli.js test` passed 7/7 using Edge.

`node tests/restart.integration.mjs mark`, `docker compose up -d --force-recreate --wait` and `node tests/restart.integration.mjs verify` confirmed that ownership and follow state survived container recreation and restored the fixture. Next step is the configured automatic Copilot re-review on PR #1.

## PR #1 independent review follow-up, 24 November

The PR head and checkout both pointed to `d1dcf09`. GitHub CLI retrieved seven review bodies, 23 inline threads and the PR conversation. The review posted by the PR author contained 11 new findings. The two preceding Copilot reviews reported insufficient quota. The earlier 12 threads comprised nine resolved threads and three already addressed in the fourth review increment. A second read confirmed the review bodies, inline comments and thread states matched, with no PR conversation comments.

| ID | Disposition | Reviewed location | Correction and regression |
|---|---|---|---|
| MT-01 | IMPORTANT | [apps/api/routes.ts, line 308](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816403) | Manual entry returns HTTP 409 and the existing release ID after recording identity conflicts. The API regression verifies that the original volume and ownership survive. |
| MT-02 | IMPORTANT | [packages/db/catalog.ts, line 186](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816414) | The VIZ parser marks an explicitly withdrawn date. PostgreSQL records one transition to an undated publication, including after a replay. Tests exercise two parsed deliveries and tracked ownership. |
| MT-03 | IMPORTANT | [apps/worker/sync.ts, line 22](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816427) | The worker groups each listing by product and format before ingestion. Tests replay contradictory dates, inspect the stored evidence and warning, and verify stable calendar history. |
| MT-04 | IMPORTANT | [packages/providers/publishers.ts, line 120](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816434) | Explicit Seven Seas novel and audiobook classifications hide matching editions. Parser and worker tests cover corrections, mixed classifications, unrelated editions, ownership, stale replays and reinstatement. |
| MT-05 | IMPORTANT | [packages/db/catalog.ts, line 109](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816450) | Older snapshots contribute claims and conflicts with their original citations and observation times. The database regression replays older observations and verifies stable evidence counts and canonical metadata. |
| MT-06 | IMPORTANT | [packages/db/catalog.ts, line 55](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816463) | A newer title updates the existing publication series and retains its old title as a searchable alias. The API regression exercises old and new titles, a stale replay, subsequent volumes and the original follow. |
| MT-07 | IMPORTANT | [packages/providers/additional/viz-onix.ts, line 153](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816473) | The VIZ importer accepts distinctive titles split into prefix and remainder for both products and series. A mixed delivery tests complete, split and short-tag forms. |
| MT-08 | IMPORTANT | [packages/providers/transport.ts, line 73](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816488) | A daily sync defers until each cached listing can be revalidated. A clock-controlled test covers the next tick and exact expiry. A BullMQ test verifies the scheduled tick survives deferral and manual jobs use the cache normally. |
| MT-09 | MINOR | [apps/api/app.ts, line 141](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816496) | The Jobs publisher filter applies before the row limit. The API regression retrieves the warning after 51 newer heartbeats and a clean publisher run. |
| MT-10 | MINOR | [apps/web/app/workspace.tsx, line 27](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816510) | The dashboard follows every release cursor with the selected window and follow filter. A browser regression finds the 251st followed edition in the 90-day view. |
| MT-11 | MINOR | [tests/calendar.e2e.ts, line 59](https://github.com/jlicata89/manga-tracker/pull/1#discussion_r4670816522) | The browser test requests a calendar-eligible edition. An earlier cancelled and later scheduled fixture exercise the selection and tracking workflow. |

Migration 011 initializes the series title observation timestamp from claims that match the existing title. Migration 012 stores cited listing issues by product and format, initializes each release's classification time and updates catalog visibility. Existing editions, date history, follows and ownership are preserved. Older discarded evidence requires another delivery to be observed again. Independent review identified a mixed classification that could hide a valid release and an internal timestamp that could leak into the release response. Both were corrected and covered by regressions.

The previous image reproduced failures in manual conflict reporting, date withdrawal, stale claims, ONIX split titles, the daily cache boundary, publisher job filtering and dashboard pagination. Verification used the isolated `manga-review-pr1` project with live publisher traffic disabled. `npm run check` passed TypeScript, ESLint and Prettier. `npm test` passed 25/25. `docker compose up -d --build --wait` upgraded the previous database and brought the production build to readiness.

`node --import tsx --test tests/database.integration.ts tests/calendar-api.integration.ts tests/job.integration.ts tests/worker-health.integration.ts` passed 26/26 against PostgreSQL and Redis. After `npm run seed`, `node node_modules/@playwright/test/cli.js test` passed 8/8 in Edge. `node tests/restart.integration.mjs mark`, `docker compose up -d --force-recreate --wait` and `node tests/restart.integration.mjs verify` confirmed that ownership and follows survived recreation and restored the fixture. The next step is the configured automatic re-review, subject to Copilot quota.

## PR #1 follow-up review corrections (MT-12 to MT-21), 28 November

The review of `92a4385` posted on 24 November reported ten findings, MT-12 through MT-21. A correction for them was found uncommitted in the main worktree, last modified on 25 November and not recorded here. It was carried over unchanged into the separate worktree `manga-tracker-pr1-fix`, on top of `4acc8d9`, and the main worktree was left untouched. Its `.factory/config.json` change was not carried over, because `main` already replaces that file. Prettier formatting was then applied to five files. The correction was reviewed against each finding and validated there.

Each finding was reproduced: the new regression tests fail against the unmodified `4acc8d9` (2 unit tests and 12 integration tests) and pass with the correction.

| ID | Correction | Regression |
|---|---|---|
| MT-12 | Release detail and the owned-editions list read every release, including excluded ones. Detail reports `excluded`. The dashboard's owned count links to a new owned-editions view. Calendar views still hide exclusions. | Own, exclude, inspect detail and unmark; the calendar and owned-calendar queries stay empty. |
| MT-13 | Rows for the same product and format merge when their populated fields agree; `unknown` status and date kind count as unpopulated. Only incompatible values need reconciliation. | Both row orders with one missing ISBN; two distinct ISBNs produce a warning. |
| MT-14 | Claims are stored once per observation (time, value, citation and parser version), so a reaffirmation is no longer suppressed when older evidence arrives later. | A@1, A@3, then B@2, with replays: the latest dated evidence is still A@3. |
| MT-15 | A stale but clean listing still advances `classification_seen`. Exclusions are compared with that time, not with `last_seen`. | Accepted, exclusion, clean, then conflict, in both arrival orders: same visibility and identity. |
| MT-16 | Migration 013 clears `classification_seen` where migration 012 copied it from a rejected identity conflict. A cleared time is treated as unknown, so any exclusion applies until a clean listing is observed again. | Upgrade fixture with a rejected day-3 conflict, beside a control with an accepted day-3 classification. |
| MT-17 | When one delivery gives different names for the same series, the delivery does not change the series title, and the sync warns. A new series first seen that way is created as "Series title pending" until an unambiguous delivery names it. | Both XML orders: warning, established name, aliases and follow preserved. |
| MT-18 | VIZ publishing status 01 (cancelled) with no date is an explicit withdrawal, like an indefinite postponement. The VIZ parser version is now 3. | Dated announcement, cancellation and replay: null date and precision, exactly one date change. Parser unit test. |
| MT-19 | A standalone `DistinctiveTitle`/`b028` is used when there is no type-01 title composite. | Mixed delivery with reference and short tags; the unrelated product still imports. |
| MT-20 | Release detail includes the publisher listing issues for its source, product and format, including contradictions recorded before the release existed. Canonical dates are unchanged. | Contradictory first listing, unambiguous second listing and replay: all dates and citations inspectable, no date change added. |
| MT-21 | Calendar search also matches the release's work aliases. | A dated volume with a distinctive title is found under both the old and new series names. |

API contract changes: `releaseDetail` gains `excluded` and `listing_issues`. The web client and the API-mocked browser fixture follow them.

Migration impact: `013_classification_evidence.sql` updates only `releases.classification_seen` for Seven Seas releases matched to a rejected identity conflict. It replaces the `catalog_releases` view with one that calls the new function `catalog_release_is_excluded`. No rows are deleted and ownership, follows and date history are untouched. Rolling back requires restoring the 012 view definition; the cleared timestamps are re-established by the next clean listing.

Known limitation: a series whose very first delivery names it inconsistently shows the placeholder title "Series title pending" until a consistent delivery arrives.

Verification on the correction, with `scripts/factory-validate.ps1 -Stage All` from PR #10 in an isolated Compose project (no live catalog, credentials or library):
- `npm run check` passed TypeScript, ESLint and Prettier, and `npm run build` passed.
- Unit tests passed 26/26.
- The guard self-test passed 40/40.
- The PostgreSQL/API/queue/worker integration suites passed 33/33.
- Playwright passed 8/8 in Edge.
- The restart persistence check passed, and teardown left no Docker resources.

Outstanding: independent review of this increment by a provider other than the implementer, merging the current `main` (PR #3 and, once merged, PR #10) into this branch, then owner acceptance. Phase 3 stays gated.

## PR #1 external review corrections (MT-22 to MT-24), 28 November

ChatGPT reviewed `8f5190c` as the external cross-provider reviewer while Codex is quota-blocked. It found MT-12 to MT-21 substantially addressed and reported three findings. Corrections are in `96c743a` and `338d263`.

| ID | Disposition | Change | Regression |
|---|---|---|---|
| MT-22 (important) | Resolved | A work created behind a disputed first delivery is titled "Series title pending". The series title update now also renames the work, but only while the work still has the placeholder and the series being renamed was the placeholder (`title_observed_at` NULL). A curated or otherwise established work title is kept. A clean listing that arrives after the disputed one but was fetched earlier now resolves the placeholder too, because series titles carry their own observation time (`observeSeriesTitle`, also called from the stale-listing path). No placeholder alias is created and competing title claims are kept. Migration 014 repairs existing placeholder works whose series all carry one observed, non-placeholder title; it is idempotent. | `job.integration.ts`: both XML orders, an older clean listing arriving after the disputed one, and a curated work title, each checking `works.title`, `publication_series.title`, preserved series and work IDs, follows, aliases and claims. `database.integration.ts`: 014 upgrade fixture with resolved, unresolved, curated and split-title works, applied twice. |
| MT-23 (minor) | Not applicable to current providers; deferred | Series titles are compared within one page. Seven Seas is the only provider with a cursor, and its two pages are separate documents (the release list and the archive) with their own fetch time and citation, so they are separate observations. VIZ ONIX and Kodansha return one document. Recorded in `apps/worker/sync.ts`; a provider that splits one delivery across pages must compare titles across its pages in its own task. | None needed. |
| MT-24 (minor) | Resolved | The synthetic seed adds an owned edition that a later publisher classification excludes. | `calendar.e2e.ts`: open it from the dashboard's owned editions, inspect the exclusion notice and the listing evidence, remove ownership, check that it leaves the owned list (API and UI) and stays out of the calendar (API and UI), then restore ownership. |

MT-01 to MT-21 corrections are unchanged. API contracts are unchanged.

Migration impact: `014_resolved_work_titles.sql` updates only `works.title`, only where it equals the placeholder and every series of the work has the same observed title. No rows are deleted. Rolling back the code leaves the repaired titles, which are correct for the previous code too.

Verification of `338d263`, with `scripts/factory-validate.ps1 -Stage All` from PR #10 at `4bdb4bc`, in an isolated Compose project with publisher traffic disabled (no live catalog, credentials, existing volumes or manga files):
- `npm run check` and `npm run build` passed.
- Unit tests 26/26.
- Compose isolation guard self-test 40/40.
- PostgreSQL, API, queue and worker integration suites 34/34.
- Playwright 9/9 in Edge.
- Restart persistence check passed; teardown left no Docker resources.

A first run on `96c743a` failed only in the new browser test, whose locator also matched the metadata-sources list; `338d263` scopes it to the listing evidence section.

Outstanding: external review of the final head by a provider other than Claude; after the owner merges PR #10, merge the latest `main` into this branch and re-run the full suite; owner acceptance. Phase 3 stays gated.

## Software Factory configuration: generated `next-env.d.ts`, 29 November

Software Factory's local hardening (SF-R06A) validates a detached snapshot of the candidate commit and stops for a human when a validation command leaves any non-ignored change. `next build` creates `apps/web/next-env.d.ts`, which is neither committed nor ignored, so with the previous configuration validation stopped after the Static stage. `.factory/config.json` now lists that exact path in `validationGeneratedFiles`. Software Factory allows a listed path only while it is untracked (`??`), so staging, committing, modifying or deleting it is still reported (SF-R06A A1, Software Factory `4215d1b`). The alternative, a `.gitignore` entry, was not chosen, because it would hide the file from every check rather than from this one validation allowance.

No application code, API contract, migration or validation command changed. PR #1 is unchanged.

Verification so far: the JSON parses and every other key is unchanged. The external review's detached-snapshot run passed all three stages with this allowance injected by hand, not read from this commit.

Outstanding: owner approval and merge of this change. After the merge, re-run the real detached-snapshot validation with the committed configuration and no manual allowance: candidate SHA, trusted validation script, Static, Unit and Integration stages, browser tests and restart persistence, snapshot integrity and removal, and unchanged existing Docker resources. Issue #11 (each stage downloads the script from `main` separately) remains a documented limitation, so `main` must not change while that sequence runs. Phase 3 and issue #4 stay gated.

## Phase 2 owner acceptance • 29 November 2026

The owner accepted Phase 2 on the merged application revision `cfce5c3` (PR #1 merge; PR #1 head `20c353b`, PR #10 merged as `94c91da`). The owner's decision, its scope and its basis are recorded on GitHub in [the owner's PR #13 comment](https://github.com/jlicata89/manga-tracker/pull/13#issuecomment-7398787062) (posted 4 December 2026 UTC; the decision was first given on 29 November). Acceptance rests on the live deployment verification below and successful CI on `main`, including the seeded Playwright browser tests in the Verify workflow. The owner did not perform a separate manual browser walkthrough. Phase 3 is not started; it needs separate owner authorization.

Live deployment:

- A separate deployment checkout, `manga-tracker-deploy`, a clone of `main` at `cfce5c3`; Docker Compose project `manga-tracker`, web on `http://localhost:3100` (loopback only). Configuration stays in that directory's private `.env`.
- `docker compose up -d --build --wait` started all five services healthy; the migration service applied migrations through `014_resolved_work_titles.sql`.
- Sign-in succeeded; an unauthenticated API request returned 401; the web page returned 200.
- Restart persistence: after `docker compose restart`, 710 releases before and after, and the API, web, worker, PostgreSQL and Redis healthy again. `docker compose restart` restarts every container at once, so the one-shot migration job started while PostgreSQL was restarting and exited with `getaddrinfo ENOTFOUND postgres`; migrations were already applied. Running `docker compose up -d --wait` afterwards completed the job with exit code 0. Use `docker compose up -d --wait` for startup or recovery; to recreate the running stack with dependency checks, use `docker compose up -d --force-recreate --wait`.

Verified live publisher coverage (first worker sync, 29 November 2026):

| Source | Result |
|---|---|
| Seven Seas | Sync completed: 934 listing entries checked; 710 print releases in the catalog, dated 12 May 2026 to 18 May 2027 |
| Kodansha | Sync failed with publisher HTTP 403 (known limitation; adapter verified only with fixtures and captured HTML) |

- 358 releases upcoming and 352 released; 76 in the next 30 days.
- No release without a date.
- 224 Seven Seas non-manga entries excluded from the calendar (187 print, 37 digital), with their source observations kept.
- No work left with the placeholder title "Series title pending" (MT-22 on live data).

Planned, not live-verified publisher coverage: Kodansha (blocked by HTTP 403); VIZ (website indexing needs written consent; the optional distributor ONIX feed is fixture-verified and needs an authorized delivery); Yen Press and Dark Horse (collectors pending access review); Comic Vine supplemental search (no key supplied). Administrators can enter releases for these publishers manually.

CI on `main` at `cfce5c3`: Validate (`Detect application` and `Static and unit validation` both passed, https://github.com/jlicata89/manga-tracker/actions/runs/46314255521) and Verify (https://github.com/jlicata89/manga-tracker/actions/runs/46314255844) succeeded.

As of 29 November, Software Factory activation for Phase 3 was tracked separately; this no longer applies since the owner put Software Factory on hold on 3 December (next section). At the time: its hardening and the generated-file configuration change are owned by the Software Factory work, issue #4 is not labelled `factory:ready`, and issue #11 remains a follow-up.

## Development workflow without Software Factory, 3 December 2026

The owner put Software Factory on hold. Development continues interactively: one owner-authorized task per feature branch, `scripts/validate.ps1`, independent review by another provider or the owner, then an owner-merged pull request (AGENTS.md, Development Workflow).

Changes:

- Removed `.factory/config.json`.
- Renamed `scripts/factory-validate.ps1` to `scripts/validate.ps1` and its test to `scripts/tests/validate.cleanup.tests.ps1`. The behavior is unchanged; only comments, messages and the doc path changed. The `Factory__*` environment scrub stays as a credential guard.
- Replaced `docs/software-factory.md` with `docs/validation.md`, which keeps validation, isolation, stale cleanup, validation account, CI and the verified `main` rulesets.
- Updated `.github/workflows/validate.yml`, `.gitattributes`, `AGENTS.md` and `CLAUDE.md`.

The outstanding Software Factory items in the entries above (the detached-snapshot re-run and issue #11) no longer apply. No migration; rollback is reverting the commit.

Validation of the renamed entry point on `46ac5ef`, run locally on 3 December:

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage Static` | Passed (`npm ci`, `npm run check`, `npm run build`) |
| `scripts/validate.ps1 -Stage Unit` | 26/26 passed |
| `scripts/validate.ps1 -Stage GuardSelfTest` | 40/40 cases as expected |
| `scripts/tests/validate.cleanup.tests.ps1` | 47/47 passed (throwaway Docker projects only) |
| PowerShell parse of both scripts | 0 errors |
| GitHub Actions on PR #14 | `Detect application` and `Static and unit validation` passed |

Not run: the full Integration stage (Compose stack, integration suites, Playwright, restart check), because the change touches only comments, messages and the doc path in that code.

Review: Copilot reported one P3 finding (this entry lacked validation results and status), corrected here. The implementer (Claude Code) also self-checked the change, which is not an independent review. Independent review by the owner or another provider is still required.

Outstanding:
- The owner updates `.claude/settings.json`: two `ask` rules name the removed `.factory/config.json` and `scripts/factory-validate.ps1`, and agents cannot edit that file.
- Factory labels and the factory sections in issues #4 to #9 and #11 remain on GitHub.

PR #14 was merged by the owner as `7876c52`. Merging it into PR #13 conflicted only where both added a section at the end of this file; both sections are kept, in date order.

PR #13 was corrected for the owner review of `1db7c18`: the owner decision is linked, the unsupported manual browser acceptance claim and the workstation path are removed, and the Software Factory note is dated as historical.

Next authorized step: re-review of the corrected PR #13 head; then the owner merges PR #13 and decides whether to authorize Phase 3, starting with MANGA-003 (issue #4).

## Phase 3 / MANGA-003 • CBZ inspector and ComicInfo.xml, 3 December 2026

The owner authorized Phase 3 on 3 December 2026, after PR #13 merged. Its packages proceed in dependency order, one at a time; each is independently reviewed and merged by the owner before the next starts. This is the first package: MANGA-003 (issue #4) on `feature/manga-003-comicinfo`.

Design note and contract: `docs/comicinfo.md`.

Changes:

- New workspace package `packages/comicinfo` (`@manga/comicinfo`), with no new dependencies (Node `zlib` and the existing `saxes`):
  - `zip.ts`: a ZIP reader for untrusted archives;
  - `inspect.ts`: `inspectCbz`;
  - `comicinfo.ts`: tolerant reader, strict validator, merge and serializer;
  - `writer.ts`: `writeCbzWithComicInfo`, copy-on-write;
  - `schema.ts` plus the vendored `schema/ComicInfo-v2.0.xsd`, pinned to Anansi commit `75d00db` (SHA-256 `3d9109ef…311c`).
- Tests: `tests/comicinfo-xml.test.ts` (12 tests), `tests/cbz-archive.test.ts` (22 tests), and `tests/support/zip-builder.ts`, which builds synthetic archives byte by byte (generated PNG pages, no copyrighted content).
- `package-lock.json`: only the two workspace-link entries for the new package.
- Documentation: `docs/comicinfo.md` (new), `docs/KNOWN_LIMITATIONS.md` (unsupported archive types, limits, pinned schema, page order, Komga not yet verified), `IMPLEMENTATION_PLAN.md` (row 3/003 and the Phase 3 authorization), `ARCHITECTURE.md` (the new package).

Coverage of the issue #4 acceptance criteria:

| Criterion | Tests |
|---|---|
| Valid XML; empty and missing ComicInfo; non-ASCII content; existing XML with unknown fields | `comicinfo-xml`: reading, empty, UTF-8/UTF-16/8-bit encodings, unknown and invalid items. `cbz-archive`: absent, empty, unreadable, nested and wrong-case ComicInfo; UTF-8 and CP437 entry names; refusal and explicit reported drop of unknown fields |
| Large archives | 72 MiB archive (48 incompressible pages, stored and deflated) written normally and with forced ZIP64 |
| Malicious archives: traversal, ratio bomb, duplicates, encrypted entries, truncated central directory | `cbz-archive`: 9 traversal and absolute-path names, 5 duplicate variants (exact, case, Unicode normalization, trailing dot, `\` separator), traditional/strong/AES encryption, truncated or miscounted directory, 32 MiB-of-zeros ratio bomb |
| Additional cases | Size lies (stopped at the declared size), CRC mismatch, corrupt deflate data, unsupported method, local/central header mismatch, overlapping entries, symlinks, Unicode Path field, prepended and appended data, entry/size/directory limits |
| Round trip: page bytes identical, same order, XML validates | Every copied entry is compared by name, position, CRC, sizes and SHA-256 of both compressed and decompressed bytes. Pages are unchanged. The written XML passes the strict v2.0 validator. The source file is unchanged |
| Schema pinned; no invented elements; `YesAndRightToLeft` only when confirmed | The XSD cross-check test, the merge policy tests and serializer refusals |

Mutation check (run once, not part of the suite): seven protections were removed one at a time, and the two new test files failed for each:
- the traversal check;
- the duplicate check;
- the encryption check;
- the ratio check;
- the writer flipping one byte of a copied entry;
- DOCTYPE acceptance;
- the right-to-left rule.

Every file was restored and verified by hash.

Validation on this branch (3 December, Windows PowerShell 5.1, Node 26 on the host, Docker 29.7.2):

| Command | Result |
|---|---|
| `npx tsx --test tests/comicinfo-xml.test.ts tests/cbz-archive.test.ts` | 34/34 passed (the large-archive test takes about 9 s) |
| `scripts/validate.ps1 -Stage All` | Passed |
| – Static (`npm ci`, `npm run check`, `npm run build`) | Passed |
| – Unit (`npm test`) | 60/60 passed (26 existing + 34 new) |
| – Integration guard self-test | 40/40 cases as expected |
| – Integration suites (PostgreSQL, API, queue, worker health) | 34/34 passed |
| – Synthetic seed and Playwright | 9 passed |
| – Restart persistence | Passed |
| – Teardown of `mtval-20261204025341-9b600d` | No Docker resources remain; the live `manga-tracker` project was untouched |

Migration impact: none. Nothing in the running application calls the package yet; rollback is reverting the commit.

Review: not yet independently reviewed. The implementer (Claude Code) is not an independent reviewer.

Open decision for the owner and reviewer: ComicInfo v2.0 has no wildcard, so elements it does not define cannot be preserved in valid XML. The writer refuses such a write unless the drop is requested and reported (`docs/comicinfo.md`, Pinned schema).

Outstanding:
- Independent review of the PR head by another provider or the owner.
- Owner merge.
- Then MANGA-004 (issue #5, the library scanner), which depends on this package.

## PR #15 Copilot review corrections (MANGA-003), 4 December 2026

GitHub Copilot reviewed `a7b0925` and left 12 findings (2 high, 10 medium). Each was confirmed against the code before it was fixed; none was dismissed.

| Finding | Resolution |
|---|---|
| Malformed extra blocks hid a differing Unicode Path record; the writer dropped the whole block | New `invalid-extra-field` error for central and local extra fields whose records do not fill them exactly. The writer now refuses, rather than empties, a block it cannot parse |
| Unicode Path records in local headers were not checked | `extraFieldProblems` checks central and local records alike: a malformed record is `invalid-extra-field`, and a differing or non-UTF-8 name is `ambiguous-name` |
| Attributes on scalar elements were lost | Recorded in `unknown` as `Element@attribute`, like root, Pages and Page attributes |
| Children and text inside Page, Pages and the root were lost | Children are kept as `unknown` items (`Pages/Page[n]/Child`) with their text and attributes. Non-whitespace text is kept as `…#text` |
| Duplicate elements were removed from the document | Kept as `invalid` items (`Series[2]`), so writing needs an explicit, reported drop. The reader still uses the first occurrence and warns |
| The strict validator checked prefixes, not namespaces | The second pass resolves namespaces: an element in any namespace, or an attribute in a namespace other than `xmlns` or `xsi`, is reported at every depth |
| The strict validator decoded only UTF-8 | It now uses the reader's encoding-aware decoder (UTF-16 and declared 8-bit encodings) |
| Local-header structural errors escaped as exceptions | Each local header check reports a `ZipStructureError` as a problem; filesystem errors still propagate |
| Directory entries were never verified | Only a physically empty entry (no bytes, size 0, CRC 0) is skipped; a directory with any bytes is decompressed and checked |
| Writer cleanup could delete a file moved into the destination path | The writer records the device and inode of the file it created. It removes the destination only while it is still that file, and fails without touching it if it was replaced |
| ZIP64 disk number was not read | When the start disk is `0xffff`, the ZIP64 record's disk number must be present and 0 |
| Data descriptors were sized from the archive's ZIP64 flag and not compared | Each descriptor layout is tried (with or without its signature, 32- or 64-bit sizes; the entry's own ZIP64 format first) and accepted only when its CRC and sizes match the central directory. Local and central flags must now agree exactly, data-descriptor bit included |

Tests:
- `tests/comicinfo-xml.test.ts`: 2 new tests, now 14 in total; the existing unknown-items test expects the duplicate.
- `tests/cbz-archive.test.ts`: 6 new tests, now 28 in total. They cover malformed and local extras, ZIP64 disk numbers, an out-of-range local ZIP64 size, directories with data, descriptor formats and mismatches, and cleanup after a failed verification.
- The fixture builder gained options for local extras, mixed ZIP64 headers, descriptor CRCs, central flags and ZIP64 disk numbers. Its ZIP64 descriptors now use 64-bit sizes.

Mutation check (run once): each of the 12 fixes was reverted on its own, and the two test files failed every time. All files were restored and verified by hash. The replacement case of the writer cleanup can only be reached through a race, so no test covers it. The new test covers removal of the writer's own output.

Validation (4 December, Windows PowerShell 5.1, Node 26):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage Static` | Passed: `npm ci`, `npm run check` (tsc, ESLint, Prettier) and `npm run build` |
| `scripts/validate.ps1 -Stage Unit` | 68/68 passed |

Integration and browser stages were not rerun. No application, worker or API code calls the package, and they passed on `a7b0925`.

Review: the corrections still need independent re-review on the new head.

## PR #15 second Copilot review corrections (MANGA-003), 5 December 2026

Copilot reviewed `4dad78f` and left 10 new findings (1 high, 9 medium). Four older threads were re-anchored to the new head; `4dad78f` had already fixed them. Each new finding was confirmed against the code before it was fixed; none was dismissed.

| Finding | Resolution |
|---|---|
| Compressed bytes after the deflate stream were ignored; padding could lower the declared ratio past the bomb check | `inflateEntry` rejects an entry (`corrupt-data`) when the inflater consumes fewer bytes than its compressed size. A test confirmed that Node's inflater stops at the end of the stream |
| `trim()` accepted a vertical tab around a rating, which the serializer then wrote | Values are trimmed of XSD whitespace only (space, tab, CR, LF) |
| `xsi:*` attributes were ignored by prefix, so a rebound prefix lost data | The reader resolves namespaces. It ignores only namespace declarations and the real `xsi` schema-location hints; every other attribute is evidence. An unbound prefix is now `invalid` (not namespace-well-formed) |
| Empty elements did not take their XSD defaults | `FIELD_DEFAULTS` in `schema.ts`, cross-checked against the vendored XSD by the schema test, is applied to empty elements |
| A prefixed `o:Image` was mapped onto `Image` | Only unqualified attributes are `ComicPageInfo` attributes; prefixed ones are kept as unknown items |
| Strict validation accepted ` Yes ` for enumerations | The strict pass checks enumeration text as written |
| `xsi:nil` and other schema-instance attributes passed strict validation | Only the schema-location hints are allowed; `xsi:nil` is reported by both the reader and the strict pass |
| The zero-size shortcut skipped empty deflated entries and empty pages | The shortcut is removed: every entry is verified, and an empty page gets `page-not-image` |
| The writer accepted `YesAndRightToLeft` without confirmation | `confirmedRightToLeft` is required by the writer too, unless the source's ComicInfo already has the value |
| The source could be replaced between inspection and copy | The writer opens the source once (`inspectHandle`) and inspects and copies through that handle, comparing its size and `mtimeNs` after the write |

Tests:
- `tests/comicinfo-xml.test.ts`: 2 new tests, now 16 in total. The schema test also checks the XSD defaults.
- `tests/cbz-archive.test.ts`: 3 new tests, now 31 in total. The round-trip test now passes `confirmedRightToLeft`.

Mutation check (run once): each of the 9 testable fixes was reverted on its own, and the tests failed every time.
- The first runs of two mutations survived: the rebound-prefix and prefixed-attribute mutations. The rebound-prefix test was strengthened, and the prefixed-attribute mutation was corrected to restore the original bug. Both are now caught.
- The source-replacement fix can only be reached through a race, so no test covers it.
- All files were restored and verified by hash.

Validation (5 December, Windows PowerShell 5.1, Node 26):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage Static` | Passed: `npm ci`, `npm run check` (tsc, ESLint, Prettier) and `npm run build` |
| `scripts/validate.ps1 -Stage Unit` | 73/73 passed |

Integration and browser stages were not rerun, because nothing in the application calls the package.

Review: the corrections need independent re-review on the new head.

## PR #15 owner review corrections (MANGA-003), 5 December 2026

The owner independently reviewed `42e7330` ([review](https://github.com/jlicata89/manga-tracker/pull/15)) and required two changes. The owner verified the earlier trailing-deflate, XML validation and source-handle fixes. Both findings were confirmed against the code and fixed.

| Finding | Resolution |
|---|---|
| P2: the writer could omit source ComicInfo items without reporting a drop, because it checked only the caller's document | The writer compares the source's inspected `ComicInfo.xml` with the write. The source's unknown and invalid items, or the whole file when it could not be read, need `dropUnrepresentable` and appear in `WriteResult.dropped`, each item once, even for a document built without `mergeComicInfo` |
| P2: failed-write cleanup could remove a replacement file, because the identity check and path-based deletion were separate, and the identity was sometimes unknown | Output goes to a private `mkdtemp` staging directory next to the destination. It is verified there and published with a hard link, which fails rather than replace an existing name. Cleanup removes only the staged file and its empty staging directory; the destination path is never deleted. The identity-based cleanup is removed |

Tests (`tests/cbz-archive.test.ts`, now 33):
- A writer-level regression for a directly built replacement document. It covers refusal, an explicit drop, merged documents without duplicate reports, and an unreadable source `ComicInfo.xml`.
- A failed write never creates the destination and leaves no staging behind.
- A file created at the destination while the writer is running stays untouched, and the write fails. The test waits for the staging directory and then creates the file; it passed 5 of 5 isolated runs.

Mutation check (run once): each fix was reverted on its own (the source-item check, the no-replace publish replaced with `copyFile`, and the staging cleanup), and the tests failed every time. All files were restored and verified by hash.

New limitation (`docs/KNOWN_LIMITATIONS.md`): the destination filesystem must support hard links. A crash can leave a `.comicinfo-staging-…` directory holding an unpublished copy.

Validation (5 December, Windows PowerShell 5.1, Node 26):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage Static` | Passed |
| `scripts/validate.ps1 -Stage Unit` | 75/75 passed |

Integration and browser stages were not rerun, because nothing in the application calls the package.

Review: the corrections need the owner's re-review on the new head.

## Phase 3 / MANGA-004 • Read-only library scanner, 5 December 2026

PR #15 (MANGA-003) was merged by the owner as `3271f2f` after the owner's independent re-review. Under the Phase 3 authorization of 3 December, MANGA-004 (issue #5) is implemented on `feature/manga-004-scanner`. Design note: `docs/library-scanner.md`.

Changes:
- `packages/db/migrations/015_library.sql` (additive, new tables only): `library_roots`, `scan_jobs` (one running per root), `library_files` (unique `(root_id, relative_path)`, SHA-256, `mtime_ns`, device and inode, archive status, ComicInfo summary, path evidence, `unseen_since`, `missing_since`) and the append-only `library_file_events`. `manual_tracking` is untouched.
- New workspace package `packages/library` (`@manga/library`):
  - `paths.ts`, `walk.ts`, `evidence.ts` and `fingerprint.ts`: pure modules;
  - `scan.ts`: the scanner, on PostgreSQL;
  - `roots.ts`: rejects overlapping roots, including through links;
  - `cli.ts`: `npm run library`.
- `apps/worker`: a separate `library` queue, concurrency 1. A `scan-all` schedule exists only when `LIBRARY_SCAN_INTERVAL_MS` is set (Compose passes it to the worker, empty by default).
- `Dockerfile` copies the `comicinfo` and `library` workspace manifests before `npm ci`. `package.json` adds the `library` script; `package-lock.json` adds the workspace link.
- Docs: `docs/library-scanner.md` (new), `docs/KNOWN_LIMITATIONS.md`, `ARCHITECTURE.md`, `IMPLEMENTATION_PLAN.md` (row 003 merged, row 004 implemented), `.env.example`.

Scope kept out, per the issue: matching, ownership, importing, file moves, metadata writes, API endpoints and web pages (MANGA-008, 009, 010). No library is mounted in Compose or tests.

Coverage of the issue #5 acceptance criteria:

| Criterion | Tests |
|---|---|
| An incremental rescan skips unchanged files; additions, renames and changes reconcile | `library-scan.integration`: no file read on rescan (`hashed` 0, `inspected_at` unchanged); a change by `mtime`; an addition; a rename across directories that keeps the row id with a `moved` event; full mode re-reads everything |
| An offline root never marks files deleted; restoring and rescanning recovers | A missing root path and an empty mount point both give `root-unavailable` with no row changed; the restored root rescans unchanged. Also: the grace period, a restore after missing, the mass-disappearance hold, and unreadable directories never unseen |
| Corrupt archives, duplicate SHA-256, non-ASCII paths and existing ComicInfo | First-scan test: a corrupt archive is `corrupt`, byte duplicates are counted and both kept, a Japanese path is preserved, and ComicInfo fields and unknown elements are summarized |
| 100,000-record benchmark without unbounded memory growth | The benchmark test (results below) |
| Migrations apply twice cleanly on an isolated database | Applied twice at suite start and once more in the test, in a fresh schema of the isolated stack |
| Read-only, bounded concurrency, checkpoint, no links outside roots, permission errors | `library-walk.test` (walk order and resume after every checkpoint, links and junctions not followed, exclusions, unreadable directories), plus the integration resume-after-crash test (each file hashed once) |

Validation (5 December, Windows PowerShell 5.1, Node 26 on the host, Docker Desktop):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Static (`npm ci`, `npm run check`, `npm run build`) | Passed |
| – Unit (`npm test`) | 84 passed, 1 skipped (the unreadable-directory test cannot withdraw permissions on Windows; the integration suite covers it in the Linux container) |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites (5 files, in the API container) | 44/44 passed (34 existing + 10 new), 367 s |
| – Synthetic seed and Playwright | 9 passed |
| – Restart persistence | Passed |
| – Teardown of `mtval-20261205034251-2b7386` | Completed; the live `manga-tracker` containers were untouched (up 5 days) |

The worker's `LIBRARY_SCAN_INTERVAL_MS` line in `docker-compose.yml` was added after this run had rendered the Compose file, so the Integration stage did not cover it. It passes an empty value by default, so no scan is scheduled; the worker code that reads it was covered.

Benchmark (`tests/library-scan.integration.ts`, isolated stack: API container `node:24-bookworm-slim`, Node v24.23.0, linux x64, Docker Desktop on Windows 10, PostgreSQL 17):

| Measure | Result |
|---|---|
| Files | 100,000 synthetic CBZ (1,000 directories of 100, two stored entries each) |
| Generation | 40.8 s |
| First scan (hash and inspect everything) | 280.9 s, about 356 files/s, concurrency 2, batches of 250 |
| Incremental rescan (nothing changed) | 36.3 s |
| Heap after GC at each tenth | 13 MiB at every tenth (growth 0 MiB; the test fails at 64 MiB) |
| Peak RSS | 295 MiB |

There is no speed target; these figures describe this machine only. The benchmark takes about 6 of the 10 minutes the Integration stage allows its suites. Owner decision (5 December 2026): the full 100,000-file benchmark stays in every Integration validation, so a change that raises the scanner's memory use is caught during testing. It is test-only and never runs in the deployed application.

Fixed memory ceiling (owner request, 5 December): the benchmark also fails if the heap after garbage collection reaches 32 MiB at any tenth (`HEAP_CEILING_MIB`), so a change that raises memory use evenly fails testing too. The growth check stays.

Revalidation with the ceiling: `scripts/validate.ps1 -Stage All` passed (exit 0).

| Step | Result |
|---|---|
| Static | Passed |
| Unit | 84 passed, 1 skipped |
| Guard self-test | 40 of 40 cases as expected |
| Integration suites | 44/44 passed, 328 s |
| Playwright | 9 passed |
| Restart check and teardown of `mtval-20261205040446-c6f591` | Passed; the live `manga-tracker` containers were untouched |

This run also covered the `LIBRARY_SCAN_INTERVAL_MS` Compose line.

| Benchmark measure | Result |
|---|---|
| Generation | 40.8 s |
| First scan | 256.8 s, about 389 files/s |
| Incremental rescan | 21.7 s |
| Heap after GC at each tenth | 13 MiB throughout (ceiling 32 MiB) |
| Peak RSS | 297 MiB |

Migration impact: additive. Rollback is reverting the code and, after a backup, dropping the four new tables (`docs/library-scanner.md`). No library file is ever written.

Review: not yet independently reviewed. The implementer (Claude Code) is not an independent reviewer.

Outstanding:
- Independent review of the PR head by another provider or the owner.
- Owner merge.
- Then MANGA-008 (issue #6, matching).

## PR #16 Copilot review corrections (MANGA-004), 5 December 2026

Copilot reviewed `b4eab29` and left 13 findings (6 P1, 7 P2). Each was confirmed against the code before it was fixed; none was dismissed.

| Finding | Resolution |
|---|---|
| P1: hashing and inspection reopened a path the walk had checked, so a swapped link could be read, and two opens could mix files | New `read.ts`: each file is opened once with `O_NOFOLLOW` where available. It is read only if the open file has the walked device and inode and its real path is inside the root (`/proc/self/fd` on Linux, a checked `realpath` elsewhere). SHA-256 and `inspectHandle` read that one handle, and stability is checked on the handle afterwards |
| P1: `EIO`, `ESTALE` and `ENOTCONN` became "unreadable" and reconciliation went on; the inspector called them corrupt | Only permission errors give a retryable unreadable row. Every other read error stops the scan (`failed`, or `root-unavailable`) with nothing marked missing. `packages/comicinfo/inspect.ts` throws operating-system errors instead of reporting `corrupt-data` |
| P1: stale-scan takeover was not atomic | The takeover is one `UPDATE … WHERE heartbeat stale … RETURNING` that sets a new `lease`. Batch writes, failure writes and completion are fenced on the lease (`ScanLeaseLostError`) |
| P1: the heartbeat was renewed only per batch | A background heartbeat renews the lease every 30 s (`heartbeatMs`), also during slow reads. Losing the lease stops work at the next check, including between hash chunks |
| P1: an empty mount point on resume could mark the rest missing | The checkpoint records the root's device and inode. A resume on a different root fails the old scan and starts over, so the empty-root guard applies. Completion also requires the same identity |
| P1: a directory could be replaced by a link after its parent was listed | The walk checks each directory with `lstat` before listing (a link is reported, not followed) and again after; a changed directory is skipped. Files are also protected by the open-time containment check |
| P2: concurrent root registration could create overlapping roots | Overlap check and insert in one transaction under an advisory lock |
| P2: new files diluted the mass-disappearance guard | The baseline is files present before this scan (`first_seen_scan_id` is not this scan) |
| P2: dry-run `wouldBeUnseen` disagreed with a real scan | Counted from the same population: present rows outside skipped paths, less present rows seen |
| P2: a move indexed by a scan that never completed was stranded | Move and "added" candidates include rows first seen by any scan of the root that did not complete, if seen now. Their events move to the surviving row |
| P2: skipped-path overflow still allowed moves | Moves are also disabled on overflow (`maxSkipped`, default 1000) |
| P2: completion was not atomic with the job's terminal state | The completed status, counters and checkpoint commit in the reconciliation transaction |
| P2: a leading U+FEFF in a name was stripped | `TextDecoder` with `ignoreBOM: true` |

Schema: `015_library.sql` gains `scan_jobs.lease`. The migration is unmerged and has never been applied outside disposable validation databases, so it was edited in place rather than followed by a new migration.

Tests:
- `tests/library-walk.test.ts`, 5 new, now 14:
  - open-time identity and containment (a replaced file, a parent linked outside the root);
  - read-error classification;
  - a leading U+FEFF;
  - a directory swapped for a link mid-walk;
  - `sha256Handle`, its throttle and stop signal;
  - `mapLimit` stopping after a failure.
- `tests/cbz-archive.test.ts`: the inspector rethrows a disk read error (a handle that fails its last read).
- `tests/library-scan.integration.ts`, 8 new, now 18:
  - concurrent root registration;
  - exactly one winner of a stale takeover, and lease fencing;
  - heartbeat renewal during a slow batch;
  - a remounted or empty root on resume;
  - additions not diluting the guard;
  - dry-run prediction with unreadable and missing files;
  - a move after a superseded scan;
  - skipped-path overflow.

Mutation check (run once): the 7 unit-testable fixes were reverted one at a time:
- BOM handling;
- `lstat` before descending;
- the open identity check;
- the open containment check;
- fatal error classification;
- the inspector's rethrow;
- `mapLimit` stopping.

Each was caught. The `mapLimit` mutation first survived; its test was strengthened to two workers and now catches it. The database-side fixes are covered by the integration tests above, but were not mutation-tested, because each run needs the isolated stack. All files were restored and verified by hash.

Validation (5 December, Windows PowerShell 5.1, Node 26 on the host):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Unit | 89 passed, 1 skipped |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites | 52/52 passed |
| – Playwright | 9 passed |
| – Restart check and teardown of `mtval-20261205195915-ee3ca6` | Passed; the live `manga-tracker` containers were untouched |
| Benchmark (same run) | First scan 200.0 s (about 500 files/s), rescan 18.5 s, heap 13 MiB at every tenth, peak RSS 293 MiB |

The `mapLimit` test was strengthened after that run, and Static and Unit were rerun for it.
- The first rerun stopped because `npm ci` exceeded its 720 s limit while downloading packages (a slow registry, not a code failure). It had already removed `node_modules`, so Unit could not find `tsx`.
- The retry passed: Static passed (`npm ci` took 12 minutes), and Unit passed with 89 tests and 1 skipped.

Review: the corrections need independent re-review on the new head.

## PR #16 owner re-review corrections (MANGA-004), 5 December 2026

The owner independently re-reviewed `3c31d7e` and found two remaining issues. The owner confirmed the lease, atomic-completion, read-error and same-handle fixes. Both findings were confirmed against the code and fixed.

| Finding | Resolution |
|---|---|
| P1: containment was verified only for content reads; unchanged files and reused hashes could be indexed from a listing reached through a replaced ancestor | The walk checks containment before anything reaches indexing. A directory (before it is listed) and a file (before it is reported) must have a real path inside the root that resolves to the device and inode just seen. Otherwise an `outside` event is reported: not indexed, counted as `replaced`, and its row protected for the scan |
| P2: moves were applied before the mass-disappearance hold, and changed what the hold counted | The hold is decided first, from the rows absent before any reconciliation. A held scan applies no move, `added`, unseen or missing change. New rows carry `reconciled = false` (new column in the unmerged `015_library.sql`) until a completed, accepted scan reconciles them, so a held scan's move is found by the accepted rescan. Move and `added` candidates are the unreconciled rows seen now |

The guard's baseline stays "present and first seen before this scan". Basing it on `reconciled` was tried and rejected: rows indexed by a crashed first scan would not count, so an empty mount point on resume could mark them missing.

Tests:
- `tests/library-walk.test.ts`, now 16, adds 2 tests: a parent swapped for a link after listing (a file reported `outside`), and a subdirectory reached through a swapped ancestor (reported once, not listed).
- `tests/library-scan.integration.ts`, now 19, adds the regression the owner asked for: a held mass disappearance with a move candidate. The held scan records no events and keeps the old row at its path. The accepted rescan records the move once, keeping the id, and a further scan records nothing. The dilution test also checks that a held scan leaves its new rows unreconciled.

Mutation check: removing the per-file check and, separately, the per-directory check each failed a test. The directory mutation first survived, because the per-file check alone still caught every file; the subdirectory test was added for it. Files were restored and verified by hash.

Validation (5 December, Windows PowerShell 5.1, Node 26 on the host):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Unit | 91 passed, 1 skipped |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites | 53/53 passed, 412 s |
| – Playwright | 9 passed |
| – Restart check and teardown of `mtval-20261205215548-ce29d1` | Passed; the live `manga-tracker` containers were untouched |
| Benchmark (same run) | First scan 293.1 s (341 files/s), incremental rescan 52.7 s, heap 13 MiB at every tenth, peak RSS 306 MiB |

Containment costs a `realpath` and a `stat` per file. The 100,000-file rescan rose from 18.5 s (previous run) to 52.7 s; the first-scan time varies between runs (200 s to 293 s). The integration suites now take 412 s of the 600 s the Integration stage allows them.

Review: the corrections need the owner's re-review on the new head.

## PR #16 owner second re-review corrections (MANGA-004), 6 December 2026

The owner independently re-reviewed `b063e36` and confirmed that the hold decision now runs before moves, and that the traversal tests cover ancestor links already in place when they are checked. Two findings remained; both were confirmed against the code and fixed.

| Finding | Resolution |
|---|---|
| P1: a directory was checked by path and then listed by path in a separate operation, so an ancestor swapped in between could redirect the listing outside the root | On Linux (the containers) `walkLibrary` opens each directory once with `O_DIRECTORY \| O_NOFOLLOW`, requires the open handle to be the directory `lstat` saw (device and inode), and requires its `/proc/self/fd` path to be inside the root. It then lists through that link, which the kernel resolves to the open directory and not by name, and checks the handle's path again afterwards. The root is listed the same way. Node has no `openat`, so non-Linux development hosts keep a by-path listing with real-path checks before and after. That narrows the window but does not close it; it is documented in `docs/library-scanner.md` and `docs/KNOWN_LIMITATIONS.md` |
| P2: a skipped-path overflow with zero newly absent rows left `missingHeld` at 0, so reconciliation ran and an already-missing row could be moved | The completion transaction keeps a separate `held` flag, set by an overflow or by the mass-disappearance guard, and reconciles only when not held |

Tests (`tests/library-scan.integration.ts`, now 21):
- **Overflow:** an overflow with zero newly absent rows and an already-missing move candidate. The held scan reports `missingHeld` 0, moves nothing, adds nothing, and the row stays missing at its old path. The next complete scan records the move against the surviving row.
- **Ancestor swap:** an ancestor of `a/b` is swapped for a link to outside the root exactly between the directory's check and its listing, then restored, through new `beforeList`/`afterList` test hooks on `walkLibrary`. Nothing outside the root may appear, and `a/b/x.cbz` is reported. The test is in the integration suite because the Unit stage runs on Windows, where handle listing does not exist. It fails, rather than skips, if the container cannot list by handle.

The first run of the two new tests failed on test defects, which were corrected:
- The overflow fixture's unreadable directory held a CBZ file. Because overflow does not remember skipped paths, that file counted as newly absent. The unreadable directory is now empty.
- The walk events were serialized with `JSON.stringify` while still carrying BigInt stats.

Mutation check: with handle listing disabled and the gate restored to `missingHeld === 0`, `scripts/validate.ps1 -Stage Integration` failed exactly the two new tests (53 passed, 2 failed). The ancestor-swap test reported `a/b/evil.cbz` from outside the root; the overflow test recorded a move. Files were restored and verified by SHA-256.

Validation (6 December, Windows PowerShell 5.1, Node 26 on the host):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Unit | 91 passed, 1 skipped |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites | 55/55 passed, 311 s |
| – Playwright | 9 passed |
| – Restart check and teardown of `mtval-20261206232958-375ded` | Passed; the live `manga-tracker` containers were untouched |
| Benchmark (same run) | First scan 231.3 s (432 files/s), incremental rescan 35.0 s, heap 13 MiB at every tenth (growth 0), peak RSS 300 MiB |

Database migration impact: none in this round. Review: the corrections need the owner's re-review on the new head.

## PR #16 owner third re-review corrections (MANGA-004), 7 December 2026

The owner independently re-reviewed `43e252c`. The owner confirmed that the overflow fix is correct and that the Linux handle listing closes the reported ancestor-swap window. Two containment findings remained; both were confirmed against the code and fixed.

| Finding | Resolution |
|---|---|
| P1: on a host without `/proc` (Windows, macOS, or Linux without a usable `/proc`), a scan still ran on the by-path listing with the known race | `scanRoot` refuses before any job is recorded, with the new `ListingUnsupportedError`; the CLI reports it and exits 1. `walkLibrary` also refuses by itself unless the caller passes `allowPathListing`, which only the Windows unit tests do. Scans run in the Linux containers (documented in `docs/library-scanner.md` and `docs/KNOWN_LIMITATIONS.md`) |
| P1: the walker resolved the root independently of the scanner, so a root replaced after the scanner captured its identity could be listed and indexed before the final identity check | The scanner verifies the root once: its real path, then the device and inode at that path. It passes that `VerifiedRoot` to `walkLibrary` as `expectedRoot`. Before listing anything, the walk refuses (`RootUnavailableError`, `REPLACED`) a root whose real path, device or inode differs. On Linux, the root's handle listing is tied to that same identity. Child paths are built from the verified real path, no longer from the configured path |

Tests:
- `tests/library-walk.test.ts`, now 18, adds 2. One checks that a walk without handle listing is refused unless the caller opts in (it runs on Windows and skips on Linux). The other checks that a root that is no longer the verified directory, by device and inode or by real path, is refused before any event. The other Windows walk tests now opt into by-path listing explicitly.
- `tests/library-scan.integration.ts`, now 22, adds a regression through a new `beforeWalk` test hook: the root is replaced after the scanner verified it and before the walk. The scan ends `root-unavailable` with `seen` 0, nothing from the replacement is indexed, and nothing is marked missing or recorded.

Mutation checks:
- Disabling both walk refusals failed exactly the 2 new unit tests (15 passed, 2 failed).
- Removing `expectedRoot` from the scanner's walk call failed exactly the new integration test under `scripts/validate.ps1 -Stage Integration` (55 passed, 1 failed; it saw 1 file).
- Files were restored and verified by SHA-256.

Validation (7 December, Windows PowerShell 5.1, Node 26 on the host):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Unit | 93 passed, 1 skipped |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites | 56/56 passed, 353 s |
| – Playwright | 9 passed |
| – Restart check and teardown of `mtval-20261207134609-58d2ef` | Passed; the live `manga-tracker` containers were untouched |
| Benchmark (same run) | First scan 259.0 s (386 files/s), incremental rescan 43.3 s, heap 13 MiB at every tenth (growth 0), peak RSS 317 MiB |

Database migration impact: none in this round. Operational change: `npm run library -- scan` now refuses to run on Windows or macOS hosts; run it in the worker or API container. Review: the corrections need the owner's re-review on the new head.

## PR #16 owner fourth re-review corrections (MANGA-004), 10 December 2026

The owner independently re-reviewed `08320e5` and reported three findings. All were confirmed against the code and fixed.

| Finding | Resolution |
|---|---|
| P1: the root's identity was checked before the first listing, but children were then resolved through the root's path, so a root remounted or replaced during the walk could have its files committed by later batches | The scanner opens the root once (`openRoot`) and takes the identity from that handle. `walkLibrary` opens each directory from its parent's open handle (`/proc/self/fd/N/name`, `O_NOFOLLOW`) and keeps one handle open per level; files are hashed and inspected from the root's handle. No path is resolved again from the top. Each directory must still be at its expected path when it is listed and when each of its files is reported; if the root itself moved, the walk stops and the scan ends `root-unavailable`. This replaces the per-file `realpath` and `stat` |
| P2: a move kept the surviving row's `reconciled = false` when an interrupted first scan had indexed it, so the next scan recorded a false `added` event | The move sets `reconciled = true` on the surviving row |
| P2: a `failed` scan completed its BullMQ job and the CLI exited 0 | The worker fails the job with the scan's id and message; `scan-all` scans every root first. The CLI prints the result and exits 1. The result stays in `scan_jobs`. `root-unavailable` (an offline share) stays a normal outcome: the job completes and the CLI exits 0 |

Files: `packages/library/walk.ts`, `scan.ts`, `cli.ts`, `apps/worker/library.ts`, `docs/library-scanner.md` and the tests below.

Tests:
- `tests/library-scan.integration.ts`, now 26, adds 4:
  - a root replaced after the first committed batch, by a directory with the same paths, other content and an extra file: no row changes;
  - a root swapped only while a subdirectory is listed, then restored, and a root swapped between two entries;
  - no directory handle left open after a complete, abandoned or failed walk;
  - a move of a row an interrupted first scan indexed, followed by a scan that records nothing.
- `tests/library-jobs.integration.ts`, new, 1 test on a throwaway queue: a real I/O error (`ENAMETOOLONG`) fails the `scan` and `scan-all` jobs and the CLI, the next root is still scanned, the result is kept, and an offline root is not a failure.
- `tests/library-walk.test.ts`: two expectations now depend on the host. A handle walk reports an entry of a directory renamed inside the root as skipped (`MOVED`); the Windows by-path walk reports it as `outside`. The unit suite passed on Linux as well (93 passed, 1 skipped).

Mutation checks, in throwaway containers with a smaller benchmark: the previous code failed all 5 new tests. Removing each of these failed its tests: `reconciled = true`, the worker's failure, the CLI's exit code, child access through handles, the moved-root check and the closing of handles.

One-off check with a real mount (a throwaway container with `SYS_ADMIN`): a tmpfs was mounted over the root after the first batch. The previous code committed the replacement's content for two existing rows and a file that exists only there. The new code left every row describing the original root. Both ended `root-unavailable`. This is not in the suite, because the validation containers cannot mount.

Validation (10 December, Windows PowerShell 5.1, Node 26 on the host):

| Command | Result |
|---|---|
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Unit | 93 passed, 1 skipped |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites | 61/61 passed, 302 s |
| – Playwright | 9 passed |
| – Restart check and teardown of `mtval-20261211010527-48ebaf` | Passed; the live `manga-tracker` containers were untouched |
| Benchmark (same run) | First scan 231.2 s (433 files/s), incremental rescan 31.4 s, heap 13 to 14 MiB at every tenth (growth 0), peak RSS 298 MiB |

Limitations: a running scan keeps the root open, so the share cannot be unmounted normally until the scan stops. GitHub's `Verify` workflow runs four named integration suites and neither library suite, so the scanner's integration evidence comes from the local `validate.ps1` run; changing CI was outside this task.

Database migration impact: none. Rollback: revert the commit; no stored data changes shape. Review: the corrections need the owner's re-review on the new head. Next step after acceptance and the owner's merge: MANGA-008.

## PR #16 owner fifth re-review correction (MANGA-004), 12 December 2026

The owner independently re-reviewed `9343c6e` and accepted the three earlier corrections. One new finding was confirmed against the code and fixed.

| Finding | Resolution |
|---|---|
| P2: `mapLimit` rejected at the first failure while other reads were still running. The scan could close the root handle under them, and a read already open could keep hashing after BullMQ started the next job, overlapping two scans | `mapLimit` records the first failure, starts no new item and aborts a stop signal. It settles only after every call has settled, then rethrows the first failure. The scan's per-file check now also throws once that signal is aborted, so other reads stop before their next 1 MiB read. `sha256Handle` waits out its throttle in steps of at most 100 ms and checks between them, so a slow throttle also stops within about 100 ms. An inspection already under way finishes its archive; `packages/comicinfo` was not changed |

Files: `packages/library/fingerprint.ts`, `read.ts`, `scan.ts`, `docs/library-scanner.md` and the tests below. Contract change: `mapLimit`'s callback receives a second argument, an `AbortSignal`; its only caller is the scanner.

Tests:
- `tests/library-walk.test.ts` adds 2 unit tests: `mapLimit` rejects only after a call in flight has finished its cleanup, reports the first failure rather than a later one, and asks that call to stop; a throttled hash stops during its wait.
- `tests/library-scan.integration.ts`, now 27, adds 1: one file fails with a real I/O error (`ENAMETOOLONG`, from a file whose directory path fits in PATH_MAX but whose own path does not) while a throttled 512 KiB file is being read. The scan fails on that file, no file handle under the root is open when `scanRoot` returns, and the slow read stopped early.

Mutation checks: both unit tests fail on `9343c6e`. In a throwaway container, the integration test fails with all of `9343c6e`'s versions of the three files (a read still open when the scan returned, 210 ms in), with only the old throttle (8,050 ms), and with only the old scan callback (8,112 ms).

Validation (12 December, Windows PowerShell 5.1, Node 26 on the host):

| Command | Result |
|---|---|
| `npm run check` | Passed |
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Unit | 95 passed, 1 skipped |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites | 62/62 passed, 487 s |
| – Playwright | 9 passed |
| – Restart check and teardown of `mtval-20261212030119-a76f85` | Passed; the live `manga-tracker` containers were untouched |
| Benchmark (same run) | First scan 349.7 s (286 files/s), incremental rescan 55.2 s, heap 13 to 14 MiB at every tenth (growth 0), peak RSS 322 MiB |

The benchmark was slower than on 10 December (231 s and 31 s). A back-to-back comparison in one throwaway container at 10,000 files, alternating old and new code twice, measured first scans of 48.6 and 48.4 s (old) against 49.1 and 49.0 s (new). The slowdown is the host's, not the change's. The integration stage used 487 s of the 600 s it allows its suites; if the host stays this slow, the benchmark's place in every Integration run may need the owner's review.

Database migration impact: none. Rollback: revert the commit. Review: the correction needs the owner's re-review on the new head. Next step after acceptance and the owner's merge: MANGA-008.

## Phase 3 / MANGA-008 • Matching, hard gates and calibration, 18 December 2026

The owner merged PR #16 (MANGA-004) as `423138c` after the owner's independent re-review of `497fd5d`, and authorized MANGA-008 (issue #6) on 18 December 2026. It is implemented on `feature/manga-008-matching`, branched from `423138c`. Design note: `docs/matching-calibration.md`.

Changes:
- New workspace package `packages/matching` (`@manga/matching`), with no new dependencies:
  - pure modules: `normalize.ts`, `isbn.ts`, `evidence.ts`, `score.ts` (the spec's provisional weights as ranking weights, policy `manga-008/provisional-1`), `decide.ts` (15 hard gates and the decision) and `calibration.ts` (logistic model, held-out split by file, reliability bins, Brier score, ECE, false-acceptance rate with a Clopper-Pearson 95% interval, per-group rates, fixed demonstration requirements);
  - `service.ts`: candidate retrieval, stored results, selections, locks, labels, settings and calibration runs on PostgreSQL.
- `packages/db/migrations/016_matching.sql` (additive, new tables only plus one settings row): `audit_events`, `calibration_runs`, `matching_settings` (threshold 0.95, exact-ISBN rule off), `file_matches`, `file_match_selections`, `field_overrides`, `series_mappings`, `match_labels`.
- `apps/api/matching.ts`: the evidence API (match, stored match, review list, selection with revision and `Idempotency-Key`, rejection, field locks, settings, calibration runs and activation), registered in `apps/api/app.ts` and described in the OpenAPI document.
- `packages/library/scan.ts`: the ComicInfo summary keeps the value of a v2.1 `GTIN` element in `identifiers`, and `INSPECTOR_VERSION` is now 2, so the next scan of each root re-reads every file once.
- `Dockerfile` copies the `matching` workspace manifest before `npm ci`; `package-lock.json` adds the workspace link.
- Docs: `docs/matching-calibration.md` (new), `docs/KNOWN_LIMITATIONS.md` (calibration status), `docs/library-scanner.md`, `ARCHITECTURE.md`, `IMPLEMENTATION_PLAN.md` (row 004 merged, row 008 implemented).

Scope kept out, per the issue: import execution, file writes, ComicInfo writes and UI. Nothing lowers or bypasses the 0.95 threshold or review: the import-plan gate fails for every file until MANGA-009 exists, so no file can be approved automatically yet.

Coverage of the issue #6 acceptance criteria:

| Criterion | Tests |
|---|---|
| All essential fixture cases in spec section 7, plus false-positive regressions | `matching.test`: one test per fixture case (same title from two publishers; English vs Japanese; omnibus vs single; `Vol. 01`, `v1`, `001`, `Vol 1.5`; `One Piece 01.cbz` style; `Series (2025) v02`; `Series Deluxe Edition 1`; variant covers; two ISBNs; similar English names; one-shot; volume vs chapter collection; missing or invalid ComicInfo; misleading filename; mismatched ISBN; duplicate copies) and four false-positive regressions (right title with wrong volume, digital file against a print edition, empty catalog, one shared word) |
| Every match below 0.95, uncalibrated, or violating a hard gate enters review | `matching.test`: a perfect raw score without calibration needs review; each of the 15 gates fails on its own trigger; calibrated threshold and margin; the exact-ISBN rule's six refusals, each on its own. `matching.integration`: every scanned file's stored status is `needs-review`, and no file is ever `auto-approved` |
| Manual selections and field locks persist across catalog refresh | `matching.integration`: a selection (choose another) and field locks survive a publisher re-delivery with a new title and date plus a full rescan; a release chosen by manual search stays scored after rematching |
| Insufficient evidence leaves automatic approval disabled; KNOWN_LIMITATIONS records the calibration status | `matching.test` and `matching.integration`: a calibration on too few labels is stored as not demonstrated and cannot be activated; `docs/KNOWN_LIMITATIONS.md` states "not calibrated, automatic approval disabled" |
| Response contents (candidates, raw score, calibrated confidence or null, per-feature evidence, conflicts, source URLs, policy version, explanation) | `matching.test` response test; `matching.integration` response and OpenAPI tests |
| Calibration framework with held-out evaluation, reliability data and a FAR interval; configurable threshold, lowering with warnings | `matching.test`: Clopper-Pearson reference values, deterministic split that keeps one file's labels together, an overconfident model fails, demonstration needs the bound within 1 − threshold. `matching.integration`: a demonstrated run on 3,200 synthetic labels activates and gives calibrated confidence; a threshold change deactivates it; lowering the threshold or enabling the exact-ISBN rule needs confirmation and a reason, warns and is audited |

Validation (18 December, Windows PowerShell 5.1, Node 26 on the host, Docker Desktop):

| Command | Result |
|---|---|
| `npm run check` | Passed |
| `npm test` | 133 tests: 132 passed, 1 skipped (the existing unreadable-directory test, which cannot withdraw permissions on Windows) |
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Static (`npm ci`, `npm run check`, `npm run build`) | Passed |
| – Unit | 132 passed, 1 skipped (37 new in `tests/matching.test.ts`) |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites (7 files, in the API container) | 75/75 passed (62 existing + 13 new in `tests/matching.integration.ts`), 309 s |
| – Synthetic seed and Playwright | 9 passed |
| – Restart persistence | Passed |
| – Teardown of `mtval-20261218025759-208c78` | Completed, no containers left. The live `manga-tracker` stack was not running before or after the run and was not touched |
| Benchmark (same run) | 100,000 files: first scan 234.4 s (427 files/s), incremental rescan 25.1 s, heap 13 to 14 MiB at every tenth (growth 0), peak RSS 321 MiB |

An earlier validation run was stopped by the implementer during its `npm ci` step, before any Compose resources existed, because a source file was changed while it ran. Only the run above counts.

Database migration impact: additive (`016_matching.sql`). Inspector version 2 makes the next scan of each root hash and inspect every file once. Rollback: revert the code and, after a backup, drop the eight new tables (`docs/matching-calibration.md`).

Review: not yet independently reviewed. The implementer (Claude Code) is not an independent reviewer.

Outstanding:
- Independent review of the PR head by another provider or the owner.
- Owner merge.
- Owner decision, after merge, on enabling the exact-ISBN rule (it stays off, and is inert until MANGA-009 supplies validated import plans).
- Then MANGA-009 (issue #7, import engine).

## PR #17 review corrections (MANGA-008), 18 December 2026

The owner requested changes on PR #17 at `a1984b6`. An independent Codex review posted by the owner raised 8 findings, and a Copilot review left 13 inline comments. Each finding was checked against the code and confirmed. The Copilot comments that are not duplicates of Codex findings are listed separately.

| Finding | Resolution |
|---|---|
| Codex P1: matching, locks and labels could attach to an unreconciled scanner row, which the scanner deletes when it settles a move | `loadFile` refuses an unreconciled row with `409 file_not_reconciled`. Every write path (match, selection, rejection, lock) reads the row `FOR SHARE` inside its transaction, so a scan cannot rewrite or delete it underneath the decision |
| Codex P1: a decision quoted only the match revision, so a replaced file or refreshed catalog candidate could be approved on evidence the reviewer never saw | `file_matches.evidence_fingerprint` stores the SHA-256 of the file row, its locks, and the identity fields of every candidate found from the file's own evidence and selection. A selection or rejection recomputes the fingerprint inside its transaction and is refused with `409 stale_evidence` when it differs |
| Codex P1: calibration evaluated candidate rows, not the decision the runtime makes, and the held-out split changed with each run's seed | Labels are one record per file (below). The false-acceptance rate and its interval count one runtime-equivalent decision per held-out file: accepted when the identity gates passed, the top confidence is at least the threshold, and the strongest alternative is at most 1 − threshold. The split seed is the policy version, so membership is stable across runs. Reliability, Brier and ECE stay over candidate examples. The demonstration minimums now count files where they concern held-out outcomes |
| Codex P1: confidence was rounded before the threshold comparison (0.94996 passed), and the margin gate used the runner-up by raw score | `calibratedConfidence` is kept at full precision. `candidate-margin` uses the highest calibrated confidence among all other candidates |
| Codex P1: the exact-ISBN rule could approve an omnibus or special edition on an ISBN alone | The rule also requires the file's stated edition types to equal the candidate's (none for a standard edition) |
| Codex P2: the candidate cap could drop the ISBN match, the selected release or a requested release | These are reserved outside the cap. The title-ranked releases are capped at 400, best series first |
| Codex P2: correcting a selection left the earlier release labeled approved | `match_labels` is one row per file and policy version: the selected release, the rejected releases, the candidate snapshot, whether the identity gates passed, and groups. A new selection replaces the old one and leaves the rejections (CHECK constraint) |
| Codex P2: idempotency keys lived on the selection row, were lost when it changed, and were not claimed atomically | New immutable `match_idempotency_keys` table. The key is claimed first with `INSERT … ON CONFLICT DO NOTHING`. A replay returns the stored match, and a key used for another file or release is refused with `409 idempotency_key_reused`, even after the selection changes. A refused request keeps no key |
| Copilot: a replay read the stored match through the pool while the transaction held the file lock (possible deadlock) | `storedMatch(fileId, c)` reads through the transaction's client |
| Copilot: an `edition` lock also suppressed format words | An edition lock replaces only edition types; a format lock replaces only formats |
| Copilot: two ISBNs in a file were not a conflict when the candidate had no ISBN | The multiple-ISBN conflict applies to every candidate |
| Copilot: a matching `Imprint` could mask a contradicting `Publisher` | A named publisher or lock decides. An imprint counts only when no publisher is named |
| Copilot: the stored row's scores were the top candidate's, even when another release was selected, and the selected release could drop out of the shown candidates | The row stores the selected release's own raw score and confidence, and the selected release is always shown |

Files: `packages/matching/evidence.ts`, `score.ts`, `decide.ts`, `calibration.ts`, `service.ts`, `packages/db/migrations/016_matching.sql`, `tests/matching.test.ts`, `tests/matching.integration.ts`, `docs/matching-calibration.md`, `docs/KNOWN_LIMITATIONS.md`, `ARCHITECTURE.md` and `IMPLEMENTATION_PLAN.md`.

Tests:
- `tests/matching.test.ts`: 44 tests (was 37). The calibration tests were rewritten for per-file labels. They cover examples from a selection and from a rejection only; a split that holds out the same files when they are given in reverse order and when the calibration reruns; one decision per held-out file, including a strongest alternative ranked third by raw score, failed identity gates, a known wrong acceptance and an unknown outcome; insufficient evidence; demonstration; and an overconfident model. New regression tests cover 0.94996 against 0.95, the strongest-alternative margin, the exact-ISBN rule on an omnibus with only an ISBN, an edition lock that keeps a "Digital" format conflict, two ISBNs against a candidate without one, and Publisher against Imprint.
- `tests/matching.integration.ts`: 16 tests (was 13).
  - New tests:
    - `stale_evidence` after a catalog re-delivery and after replacing the file on disk and rescanning;
    - an ISBN that finds its release with no title in common;
    - an unreconciled row refused for both match and lock.
  - Extended tests:
    - a corrected selection, then a rejection, then a reselection, each leaving one selection and one label record;
    - the first idempotency key still refused for another release after the selection changed;
    - the selected release's raw score persisted;
    - per-file label assertions;
    - calibration on 4,000 synthetic per-file labels, including a stable split across reruns and one evaluated decision per held-out file.

Validation (18 December, Windows PowerShell 5.1, Node 26 on the host, Docker Desktop):

| Command | Result |
|---|---|
| `npx tsc --noEmit` | Passed |
| `npx tsx --test tests/matching.test.ts` | 44/44 passed |
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Static (`npm ci`, `npm run check`, `npm run build`) | Passed |
| – Unit | 140 tests: 139 passed, 1 skipped (the existing Windows unreadable-directory test) |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites (7 files, in the API container) | 78/78 passed, 256 s |
| – Synthetic seed and Playwright | 9 passed |
| – Restart persistence | Passed |
| – Teardown of `mtval-20261218130825-7bdbd8` | Completed, no Docker resources left. The live `manga-tracker` stack was not touched |
| Benchmark (same run) | 100,000 files: first scan 177.6 s (563 files/s), incremental rescan 40.0 s, heap 13 to 14 MiB at every tenth (growth 0), peak RSS 297 MiB |

Database migration impact: `016_matching.sql` was revised in place before merge. It is unmerged and has never been applied outside disposable validation databases. Changes: `file_matches.evidence_fingerprint`; `idempotency_key` removed from `file_match_selections`; new `match_idempotency_keys`; `match_labels` redesigned to one row per file. It is still additive (new tables only). A database that applied the `a1984b6` version, such as a reviewer's local stack, has a different digest for 016 and must drop the matching tables, delete the 016 row from the migration table and migrate again. Rollback: revert the code and, after a backup, drop the nine matching tables (`docs/matching-calibration.md`).

Limitations:
- The candidate cap (400 releases) is not reached in the integration suite; its reservation is enforced by the query structure, not exercised at scale.
- A replayed selection returns the file's current stored match, which may differ from the first response if a later decision changed it.
- After a catalog refresh, a stored match of an affected file is stale until matched again.
- The evaluation uses the identity gates as recorded at labeling time. Operational gates (archive, duplicates, path, import plan) are not part of the calibration decision.

Review: the corrections need independent re-review on the new head. The implementer (Claude Code) is not an independent reviewer.

Outstanding: independent re-review, owner merge, owner decision after merge on the exact-ISBN rule, then MANGA-009 (issue #7).

## PR #17 re-review corrections (MANGA-008), 19 December 2026

The owner posted an independent Codex re-review of `7a9fe0a` requesting changes (6 findings). Each was checked against the code and confirmed. The corrections are made on top of `7a9fe0a` in the same branch.

| Finding | Resolution |
|---|---|
| P1: an approval carried over to replacement bytes | A selection stores the SHA-256 it was made on (`file_match_selections.file_sha256`); a file without a hash cannot be selected (`409 file_not_hashed`). The stored match records the hash it was computed on (`file_matches.file_sha256`). When the file's bytes differ, `GET` and the review list report it as `needs-review` with `contentChanged: true` before any rematch. Rematching keeps the selection on record with `current: false`, explains why, and leaves the file in review until it is selected again. A stale approval does not count against other files in `not-duplicate` |
| P1: manual search could approve a release changed after review | A decision may name only a candidate of the stored match. A manual search result is first added with `POST /library/files/:id/match {includeReleaseIds}` (at most 20), which scores and shows it and puts it under the evidence fingerprint; it is stored as `file_matches.included_release_ids`. Any other release is refused with `409 release_not_reviewed`, for selections and rejections. Decisions and locks keep the added releases |
| P1: calibration could evaluate a candidate the reviewer supplied | The label snapshot is the matcher's own candidate set: retrieval with no selected or added release and without series mappings created by the file's own selections. The reviewer's choice is only the outcome label |
| P1: calibration omitted accepted held-out files with unknown outcomes | Every held-out file the decision accepts is a trial. An accepted file without a verified outcome is reported as `unverified`, counted as a false acceptance in the rate and interval, and blocks demonstration. The 60-acceptance minimum counts verified acceptances only |
| P1: calibrated matching could approve an unconfirmed omnibus | New hard gate `edition-identifiable` (identity gate, 16 gates in all): the file must state exactly the candidate's edition types, as the exact-ISBN rule already required |
| P2: unknown file or release ids returned 500 | Both are checked before the idempotency key is claimed: `404 file_not_found` or `404 release_not_found`, with no key kept. Rejections check the same way |

Files: `packages/matching/decide.ts`, `calibration.ts`, `service.ts`, `packages/db/migrations/016_matching.sql`, `apps/api/matching.ts`, `tests/matching.test.ts`, `tests/matching.integration.ts`, `docs/matching-calibration.md`, `docs/KNOWN_LIMITATIONS.md`, `ARCHITECTURE.md`.

API contract changes: `POST /library/files/:id/match` accepts an optional body `{includeReleaseIds}` and can return 400, 404 and 409. The match response adds `contentChanged`, `includedReleaseIds` and `selection.current`; the review list adds `contentChanged`; gate ids add `edition-identifiable`. Selections and rejections can return `409 release_not_reviewed`, and selections `409 file_not_hashed`.

Tests:
- `tests/matching.test.ts`: 46 tests (was 44). New: calibrated approval refused for an omnibus named only by series and volume, and allowed when the file names it; calibration not demonstrated when accepted held-out files have unknown outcomes. Updated: the gate table (omnibus file against a standard release, and an omnibus release the file does not name) and per-file evaluation (the unknown-outcome file is now an unverified acceptance).
- `tests/matching.integration.ts`: 19 tests (was 16). New: an approval holds only for the bytes it was made on (stored status before and after rematch, review list, reselection binds the new hash); a manually added release that changed after review is `stale_evidence`; unknown files and releases are 404 for selection and rejection with no key kept. Updated: manual search is refused until the release is included, its label snapshot excludes it, and an unknown included release is 404; a corrected selection to a release never shown goes through `includeReleaseIds`, and a refused key is reusable.

Validation (19 December, Windows PowerShell 5.1, Node 26 on the host, Docker Desktop):

| Command | Result |
|---|---|
| `npm run check` | Passed |
| `npx tsx --test tests/matching.test.ts` | 46/46 passed |
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Static (`npm ci`, `npm run check`, `npm run build`) | Passed |
| – Unit | 142 tests: 141 passed, 1 skipped (the existing Windows unreadable-directory test) |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites (7 files, in the API container) | 81/81 passed, 344 s |
| – Synthetic seed and Playwright | 9 passed |
| – Restart persistence | Passed |
| – Teardown of `mtval-20261219160912-5d889b` | Completed; no containers, volumes, networks or images of the project left. The live `manga-tracker` stack was not touched |
| Benchmark (same run) | 100,000 files: first scan 256.5 s (390 files/s), incremental rescan 40.3 s, heap 13 to 14 MiB at every tenth (growth 0), peak RSS 318 MiB |

Database migration impact: `016_matching.sql` was revised in place again before merge (unmerged, applied only to disposable validation databases): `file_matches.file_sha256` and `included_release_ids`, `file_match_selections.file_sha256 NOT NULL`. Still additive. A database that applied an earlier version of 016 must drop the matching tables, delete the 016 row from the migration table and migrate again. Rollback: unchanged (revert the code; after a backup drop the nine matching tables).

Limitations:
- Content binding is as fresh as the scanner's hash. An incremental scan treats a file with unchanged size and mtime as unchanged, so a replacement that keeps both is detected only by a `full` scan.
- A label recorded before the file's bytes changed stays in the calibration data; it describes the evidence the reviewer decided on.
- A plain rematch without `includeReleaseIds` drops releases added by manual search (the selected release always stays scored).
- The earlier limitations remain: the 400-release cap is not exercised at scale, a replay returns the current stored match, and operational gates are not part of the calibration decision.

Review: the corrections need independent re-review on the new head. The implementer (Claude Code) is not an independent reviewer.

Outstanding: independent re-review, owner merge, owner decision after merge on the exact-ISBN rule, then MANGA-009 (issue #7).

## PR #17 second re-review corrections (MANGA-008), 20 December 2026

The owner posted an independent Codex re-review of `1822821` requesting changes (2 inline P1 findings; the reviewer's own `-Stage All` run passed). Both were checked against the code and confirmed. The corrections are made on top of `1822821` in the same branch.

| Finding | Resolution |
|---|---|
| P1: a candidate the reviewer never saw could be approved (`requireReviewed` checked the full ranking, while a match displays only the best 10) | A decision may name only a release the stored revision displayed: `storedState` reads the candidate ids from the stored result, and the release must be among them and still scored. A retrieved candidate below the display cut is refused with `409 release_not_reviewed` (selections and rejections, no key kept) and is added with `includeReleaseIds`, like a manual search result |
| P1: an old approval could become a positive label for replacement bytes, and its release could not be rejected | `match_labels.file_sha256` (NOT NULL) records the bytes the outcomes were reviewed on. A decision on other bytes starts a new record with no selection or rejections, so no outcome carries over. `409 selected_release` applies only while the selection is current; a stale selection's release can be rejected. Rejections now also need a hashed file (`409 file_not_hashed`) and their audit records the hash |

Files: `packages/matching/service.ts`, `packages/db/migrations/016_matching.sql`, `tests/matching.integration.ts`, `docs/matching-calibration.md`, `ARCHITECTURE.md`.

API contract changes: none in the schema. `release_not_reviewed` now also covers retrieved candidates the match did not display; rejections can return `409 file_not_hashed`; rejecting the release of a stale selection is allowed.

Tests (`tests/matching.integration.ts`, 21 tests, was 19):
- New: with 14 retrieved candidates the match shows 10; selecting or rejecting one of the 4 hidden ones is `release_not_reviewed`, writes no label and keeps no key; after it is included it can be selected.
- New: on the current bytes the selected release cannot be rejected; after the bytes change, rejecting another candidate starts a new label record (no selection, only that rejection, bound to the new hash), and the stale selection's release can be rejected.
- Updated: the synthetic calibration labels carry a `file_sha256`.

Validation (20 December, Windows PowerShell 5.1, Docker Desktop):

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | Passed |
| `npx tsx --test tests/matching.test.ts` | 46/46 passed |
| `scripts/validate.ps1 -Stage All` | Passed (exit 0) |
| – Static (`npm ci`, `npm run check`, `npm run build`) | Passed |
| – Unit | 142 tests: 141 passed, 1 skipped (the existing Windows unreadable-directory test) |
| – Guard self-test | 40 of 40 cases as expected |
| – Integration suites (in the API container) | 83/83 passed, 264 s, including both new tests |
| – Synthetic seed and Playwright | 9 passed |
| – Restart persistence | Passed |
| – Teardown of `mtval-20261220125857-7b695c` | Completed; no containers, volumes, networks or images of the project left. The live `manga-tracker` stack was not touched |
| Benchmark (same run) | 100,000 files: first scan 193.3 s (517 files/s), incremental rescan 28.1 s, heap 13 to 14 MiB (growth 0), peak RSS 313 MiB |

Database migration impact: `016_matching.sql` revised in place again before merge (unmerged, applied only to disposable validation databases): `match_labels.file_sha256 text NOT NULL`. Still additive. A database that applied an earlier version of 016 must drop the matching tables, delete the 016 row from the migration table and migrate again. Rollback unchanged.

Limitations: the earlier ones remain. A label recorded on earlier bytes stays in the calibration data until the next decision on the file replaces it; it describes the evidence decided on, and is bound to that hash.

Review: the corrections need independent re-review on the new head. The implementer (Claude Code) is not an independent reviewer.

Outstanding: independent re-review, owner merge, owner decision after merge on the exact-ISBN rule, then MANGA-009 (issue #7).

## Phase 3 / MANGA-008 merged, 20 December 2026

On 20 December the owner reported that the two findings of the independent re-review of `1822821` were resolved after review of `36a01d9`. That review was not posted on the PR; the owner's report is the record. The owner merged PR #17 (MANGA-008, issue #6) at 17:28 UTC on 20 December 2026 as `170c97c`, with head `36a01d9`. The validation of `36a01d9` is recorded in the second re-review section above.

State on `main`:
- Matching, hard gates and the calibration framework are in place. No calibration has been demonstrated or activated, and the import-plan gate fails every file until MANGA-009, so no file is approved automatically. Manual review, selections, rejections and field locks work.
- Migration `016_matching.sql` is now merged. Further schema changes to the matching tables need a new migration, not an edit to 016.
- Known limitations: `docs/KNOWN_LIMITATIONS.md` and the limitations in the PR #17 sections above.

Next, each needing owner authorization:
- The owner's decision on enabling the exact-ISBN rule (off by default; enabling it needs confirmation and is audited).
- MANGA-009 (issue #7), the staged importer, is the next Phase 3 package in dependency order. It has not been started.

## 20 December 2026 | Production readiness maintenance, review pending

Owner-requested branch `development/astra-production-readiness` is based on PR #18 at `0c86ff2`. Runtime and regression commits end at `c27265d`. See [the work log](DEVELOPMENT_PROGRESS.md) for individual hashes and commands, [the report](DEVELOPMENT_REPORT.md) for measurements and [the independent handoff](REVIEW_HANDOFF.md) for the review checklist. This package maintains merged Phase 1 through 3 features. No later package is authorized by this work.

Changes cover the dependency lock, API password rotation and safe logs, catalog validation, UUID manual job IDs, publisher credentials and backoff, repeated scanner holds and CLI safety, matching evidence and calendar behavior. Migration 017 adds a non-unique partial ISBN index. Back up first, allow for a write lock and retain the index and volumes on rollback. Users sign in again. Reverting credentials or the API can revive unexpired sessions. Earlier labels and selections stay stored. Review the proposed provisional-2 policy boundary and rematch stale evidence. The confidence threshold and closed import gate are unchanged.

`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All` passed on baseline (141 unit passes, one skip, 83 integration, 9 browser). The initial candidate passed 148 unit cases with one skip and 90 integration, then failed one of 13 browser tests before restart. Claude Opus 5.5 reproduced the locator failure and required changes on the uncommitted snapshot. Fixed the combobox locator, retained both overflow assertions and passed the focused test three times. Also addressed conflict deduplication, recovery after interrupted scans, log redaction, bounded sleeps with durable publisher deadlines, upgrade and dependency documentation.

Corrected run `mtval-20261221012233-f840d1` passed install, check, build, 149 unit cases (one Windows permission skip), guard 40/40, 91/91 integration, 13/13 browser, restart persistence and clean teardown. The 100,000-file benchmark took 205.600 s and 34.742 s for initial and incremental scans, peak RSS 327 MiB and heap growth 0 MiB. The PR records subsequent runs on its fixed head and CI. Seven Seas returned 720 distinct print product/format pairs in an in-memory check. Other live checks under #9 remain blocked by access. Four moderate npm entries remain.

Next is independent re-review of the pushed SHA and owner acceptance. Decisions on separate session revocation, the scoring policy version, later calibration, the exact-ISBN rule and post-merge helper worktree cleanup stay with the owner. No merge, deployment, live database or library changes. Issue #7 still requires separate authorization before #8.

## 25 December 2026 | PR #19 merged and publisher deadline follow-up

The owner merged [PR #19](https://github.com/jlicata89/manga-tracker/pull/19) as `07f0834` on 25 December. Its tree matches reviewed head `b02b32f5e9581b1013ca398e53c159d1bd27e144`. [Claude Opus 5.5's independent review](https://github.com/jlicata89/manga-tracker/pull/19#pullrequestreview-6471434480) reported **ready with follow-ups** and no open P0 through P2 findings. The owner made the merge decision. Verify and Validate passed on the merge commit.

Each of the three recorded full runs on the PR head and the reviewer's separate run passed 149 unit tests with one Windows permission skip, 40/40 isolation cases, 91/91 integration tests, 13/13 browser tests, restart persistence and teardown. The reviewer verified migration 017 on populated synthetic data. The earlier live Seven Seas counts and EXPLAIN timings remain author observations without retained output or independent reproduction.

- ASTRA-REVIEW-001 through 005 and 008 were resolved. The reviewer accepted preserving the full Retry-After deadline and checking long delays daily. The merged `manga-008/provisional-2` policy leaves version 1 labels stored but unused. No separate owner decision on that boundary is recorded here.
- 006 remains documented in [known limitations](docs/KNOWN_LIMITATIONS.md). The last audit reported four moderate entries. Session key management (007) and cleanup of helper worktrees containing earlier work (009) remain owner decisions. Existing worktrees and session settings remain intact.
- 010 adds a [publisher deadline procedure](docs/provider-policies.md#investigate-a-delayed-publisher-sync) linked from README.md. Correct only confirmed local errors, match the exact origin and observed timestamp, and preserve publisher limits. An additional same-provider read caught a distinction between calendar jobs and on-demand Comic Vine requests. The instructions now cover verification and service recovery for both.

The changes to README.md, docs/provider-policies.md, IMPLEMENTATION_PLAN.md and the progress records are documentation only. There is no migration, runtime or API change. Reverting these pages restores the previous documentation. No live database, services or library were touched.

### Documentation checks

- `npm.cmd ci --no-audit --no-fund` and `npm.cmd run check` passed on a clean archive of `07f0834`. The checked TypeScript, ESLint and Prettier inputs are unchanged. `git diff --check` passed and all seven added local Markdown links and anchors resolved.
- Tested both SQL blocks from the note against migration 005 with three synthetic rows using `docker run --rm -i --network none --user postgres --tmpfs /var/lib/postgresql/data:rw,uid=70,gid=70,mode=0700 --entrypoint sh postgres:17-alpine` and `psql -h /tmp -X -v ON_ERROR_STOP=1 -U manga -d manga`. The inspection excluded expired rows. An exact match updated one row, rollback preserved the original, a simulated extension between inspection and correction matched zero rows and the intended commit preserved the other origin and expired row.
- The reviewer specified a static check and a read for this documentation-only follow-up. No new local full suite or live service restart was performed. Independent review of the documentation commit and owner acceptance are pending.

The next planned Phase 3 feature is MANGA-009 (issue #7), subject to separate owner authorization. Automatic approval, the exact-ISBN switch and the import gate remain unchanged. MANGA-010 depends on MANGA-009.

## 25 December 2026 | PR #20 merged and MANGA-009 authorized

The owner merged [PR #20](https://github.com/jlicata89/manga-tracker/pull/20) as `1a8c5e1` and authorized [issue #7](https://github.com/jlicata89/manga-tracker/issues/7). The [Claude Opus 5.5 review of ed9aee2](https://github.com/jlicata89/manga-tracker/pull/20#pullrequestreview-6507392505) confirmed the deadline procedure and requested one optional clarification. ASTRA-REVIEW-011 is addressed in `docs/provider-policies.md`. Correcting a clock cannot establish that a publisher's requested pause has elapsed. No change to publisher scheduling or limits.

### Phase 3 / MANGA-009 implementation for review

The feature branch starts at the PR #20 merge. The owner has accepted the prerequisite calendar, ComicInfo, scanner and matching packages. This increment covers inbox processing only. No production deployment, real library access, external publisher fetch, calibration activation, exact-ISBN exception or change to the 0.95 floor.

- `apps/worker/inbox.ts`, `main.ts` and `library.ts` connect directory notifications and periodic scans to the library queue. Incomplete and held scans cannot establish stability. Recovery of approved jobs runs independently of the watcher.
- `packages/importer` implements the persisted state machine, plans, approval keys, retries and recovery. Migration `018_import_jobs.sql` adds `import_jobs` and `import_action_keys` with indexes for recovery, one active job per source and reserved destinations. It leaves existing data intact. Transitions and file actions use `audit_events`.
- `packages/matching` revalidates the evidence seen at review. Only an actual importer plan can satisfy the final plan gate. An unattended import still needs a demonstrated active calibration and all gates. A manual selection alone does not stage a file. Publisher updates, follows and manual ownership remain independent.
- `packages/comicinfo/writer.ts` supports pinned Linux file handles for the importer. The worker copies into private staging on the destination filesystem, rewrites only ComicInfo, verifies content and commits the expected SHA-256 before atomic publication. The final move uses a hard link followed by private-name cleanup after database confirmation. A plain Node rename can overwrite a late arrival. The source is always retained.
- `apps/api/app.ts`, `contracts.ts` and `imports.ts` add authenticated inbox reconciliation, status, review, preview, approval, confirmed batch approval, cancellation, rejection, ignore and retry. See [the operator guide](docs/importer.md), README, architecture, implementation plan and the scanner, matching and ComicInfo boundaries documented there. New web workflows are reserved for MANGA-010.

### Corrections and focused verification

- Same-provider engineering review identified retry accounting, zero observation counts after retry, an offline inbox blocking recovery, a delayed observation overwriting a new scan and a stale candidate window. The corrections bound retries even when cleanup fails, require fresh scans, lock the selected catalog records at recheck and recover an unacknowledged output by its pinned mount and digest. These checks are separate from independent acceptance.
- The initial combined fixture run passed 26 of 27 cases. Adding another similar series invalidated the earlier candidate list. The corrected test asserts `stale_evidence`, refreshes the match, then checks atomic batch rollback. Further runs passed 29/29, 31/31 and finally 32/32 with no skips using `node --import tsx --test tests/import-files.test.ts tests/inbox-watch.test.ts tests/import-api.integration.ts tests/import.integration.ts` in disposable non-root Linux service containers on private networks with temporary PostgreSQL and Redis storage. The two database migration passes in the integration fixture completed.
- Added coverage for a killed copy, an unacknowledged rewrite, a killed worker after publication, an offline inbox on recovery, two approvals racing for one name, an unavailable output mount, access denial, an injected ENOSPC, stale approvals, duplicate policies, quarantine, retry exhaustion and stabilization timeout. The disk-full test injects a write error without filling a host volume.
- `docker compose --project-name <unique-demo> --env-file <demo-env> -f docker-compose.yml -f - config --format json` verified the documented read-only mounts, internal database and Redis, loopback binding and disabled publisher sources. A first render with the repository sample environment failed the publisher-off check. The documented demo environment explicitly blanks the source list and passed. No host folders were mounted.
- A separate Linux process smoke test ran `npm run migrate`, `npm run seed`, `npm run library -- add-root demo /tmp/inbox --kind inbox`, `node --import tsx apps/api/main.ts` and `node --import tsx apps/worker/main.ts` in the disposable service. A synthetic one-page CBZ progressed through queue reconciliation, matching, API selection and preview. The API returned `409 dry_run` on approval. Source bytes were identical and the output directory stayed empty.

### Validation of implementation d66060b

Ran `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All` on a clean Git archive of tree `2a9b3f9cc2be22635ddf1cd265a2c46ddd881e84`, identical to commit `d66060b2c252b0d87ba7f65a26f7b0509854d1b9`. This is the repository's current entry point for the full suite referenced by issue #7. The run used isolated Compose project `mtval-20261225181145-b0ba9b`.

- `npm.cmd ci --no-audit --no-fund` installed 266 packages with deprecation and install-script warnings. No dependency or lockfile change. `npm.cmd run check` (strict TypeScript, ESLint and Prettier) and `npm.cmd run build` passed.
- `npm.cmd test` on Windows passed 154 of 163 cases with 9 platform skips (seven Linux importer cases, one directory watch and one permission case). `docker run --rm --network none <disposable-service-image> npm test` on Linux passed 162 of 163 with one skip for the unavailable-handle fallback. Each skipped case passed on the other platform.
- The Compose isolation guard passed all 40 cases.
- All 110 integration tests across nine suites passed. The 100,000-file synthetic benchmark took 308.886 s for the first scan and 48.220 s for the incremental pass. Peak RSS was 324 MiB and heap growth was zero. Synthetic seed, 13/13 Playwright tests, restart persistence and project teardown passed.

### Independent review and corrections in 5323750

Claude Opus 5.5 reviewed the actual diff through `d66060b2c252b0d87ba7f65a26f7b0509854d1b9` in a detached worktree with the specification, issue requirements, supporting code and available validation output. This was a read-only review, with no independent test execution. The verdict was **changes requested**. The reviewer saw the Windows counts while the full suite was still underway. The two unit environments and remaining results are separated above.

| Finding | Resolution or limitation |
| --- | --- |
| B1, commit failures stranded the reservation | Recovery distinguishes an absent name, a foreign file and a verified publication by directory identity, inode and SHA-256. A stale decision or racing file before publication returns to review without overwriting anything. Uncertain I/O retains the intent. Tested a rematch at COMMITTING, a competing file just before link, a fresh preview and subsequent successful import. |
| B2, interrupted rewrite left an unknown subdirectory | Pinned writes use exclusive `rewrite.part` inside the existing private attempt. Cleanup recognizes only the marker and the three named parts. A real SIGKILL after the first ZIP header now recovers. Quarantine staging is also discoverable by job UUID on retry. |
| I1, broad database locks during file transfers | Release preflight locks before the private copy and rewrite. Hash before final catalog locks and revalidate the plan under lock for publication. Classify database contention as retryable. A second connection can acquire scanner and catalog locks with NOWAIT during copy and rewrite. The job lock and root registration guard remain, and a slow mount or a batch can delay concurrent operations. |
| I2, offline and overlapping roots | Retained conservative separation of every registered root, including disabled ones. An offline root cannot be checked for aliases. Allowing writes inside scanned library roots would change the read-only boundary. Documented this operational cost in the guide and limitations. |
| I3, punctuation | Filename substitutions use fullwidth forms for non-portable punctuation, preserve braces in values and reject path separators with a dedicated error. XML stays unchanged by filename rendering. |
| I4, automatic path | Store calibrated decision evidence in the manifest and update the matching revision on success without fabricating a manual choice. The new isolated `tests/import-auto.integration.ts` uses synthetic models solely in a unique disposable schema. It tests no calibration, 0.949, a raised threshold, refusal when the test setting is below the floor, both opt-ins, collision, duplicate and successful 0.96 approval at 0.95. This supplies no real calibration evidence. |
| I5, referenced rows | Confirmed scanner move settlement deletes only unreconciled temporary rows. A rename regression preserves the reconciled file ID and historical job. Keep restrictive foreign keys. The guide records retention and the need to account for it before pruning. |

The corrected Linux run passed 36/36 with the original focused command, then 38/38 with `node --import tsx --test tests/import-files.test.ts tests/inbox-watch.test.ts tests/import-auto.integration.ts tests/import-api.integration.ts tests/import.integration.ts`. `npm.cmd run check` passed. The separate network-disabled Linux unit suite again passed 162, with only the unavailable-handle case skipped.

Two additional Linux integration checks used `docker run --rm -i --network <unique-private-network> <disposable-service-image> node --import tsx --input-type=module -` with ephemeral credentials, no host mounts, and only temporary PostgreSQL and Redis containers.

- Applying the 17 existing migration files, running `npm run seed` and then `npm run migrate` twice preserved the fixture rows exactly (three releases, one manual tracking entry and one matching settings record). Only the first invocation applied 018. The journal started empty. The read-only demo again passed.
- A second fixture ran the same API and worker entry points with file writes enabled inside the disposable container. The authenticated request selected, previewed and approved a synthetic CBZ. After restarting the worker with discovery disabled, a replay using the original key returned the completed import, the only output matched the manifest SHA-256 and the original was unchanged.

### Validation after review corrections

Repeated `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All` on the clean archive of tree `eb77edce5c8848ee2dad9055b2f90c913426659e` (commit `532375086589d331581f8199b973faea859a78e5`) in disposable Compose project `mtval-20261225182844-a37da7`. The documentation follow-up does not change the validated code, migrations, fixtures, build configuration or tests.

- `npm.cmd ci --no-audit --no-fund`, `npm.cmd run check` and `npm.cmd run build` passed. `npm.cmd test` again passed 154 tests on Windows with the same nine platform skips, all covered on Linux. The isolation guard passed 40/40 cases.
- The API container ran `node --import tsx --test` with all ten `tests/*.integration.ts` files (calendar-api, database, import-api, import-auto, import, job, library-jobs, library-scan, matching and worker-health). All 116 tests passed, none skipped. The synthetic 100,000-file benchmark recorded 269.497 s for the initial scan, 38.993 s for the incremental pass, 322 MiB peak RSS and zero measured heap growth.
- `npm run seed` and `node.exe node_modules/@playwright/test/cli.js test` passed (13/13 existing browser workflows). `node.exe tests/restart.integration.mjs mark`, forced container recreation, `node.exe tests/restart.integration.mjs verify` and teardown all passed. No test suite was omitted. Browser coverage remains the existing calendar and administration UI. The new review workflow was exercised at the API and worker boundaries.
- `git diff --check` passed. A local link check resolved all 31 relative Markdown references in the changed documentation.

### Operational limits and next step

Imports default to dry run. Originals remain in the inbox. Use private, disjoint Linux mounts and a filesystem supporting hard links. Real NAS and Komga compatibility were not tested. No production data, mounts or deployment were used. Roll back by stopping the worker, disabling discovery and writes, preserving the journal, keys, audit records, sources and outputs, then restoring compatible application images. Migration 018 can stay in place. Inspect pending approvals and any unrecognized private stage before resuming. See [inbox recovery](docs/importer.md#recovery-and-rollback).

At this documentation commit, independent re-review of the final SHA and owner acceptance are outstanding. Record the exact reviewed SHA, verdict and CI results in the PR so the review itself does not change the commit. The owner decides whether to merge. MANGA-010 remains gated until acceptance, merge and separate authorization.

### Independent re-review of 25fa042 and final follow-up

Claude Opus 5.5 reviewed `1a8c5e1..25fa042f4fe5ec2665fee040fd34ca449da5ce30` in a separate detached worktree. It inspected the cumulative diff, migration, fixtures, supporting code and recorded validation output without executing tests. The verdict was **no merge-blocking defects found**. B1, B2, I1, I3, I4 and I5 were resolved within the reported scope. It accepted the documented I2 limitation for review. The owner still decides whether to accept that operational constraint. The author verified with `git diff --name-only 5323750 25fa042` that only Markdown changed after the validated implementation. [Push CI for 25fa042](https://github.com/jlicata89/manga-tracker/actions/runs/51831290225) passed.

Commit `a21b73b64855dda9242cca6f50d1648b23e84ec7` addresses the residual recommendations.

- R1. Once a receipt confirms an absent name, the worker records exactly when the link syscall is attempted. An earlier failure such as ENOENT from a vanished source returns to review and releases the reservation. The test moves the synthetic source away before the final check and confirms that cancellation succeeds, no output appears and the original bytes survive. Failures with an uncertain link outcome still reconcile the same intent.
- R2. The operator guide explains that cancel, reject and ignore close the job for that file and content hash. A regression restores the same source and verifies that another scan leaves the decision closed.
- R3. The keep-both suffix now uses the same filename validation as the base name. A collision that would exceed the byte limit reports `invalid_destination_name` and preserves the existing file.

The same five-file focused Linux command passed 40/40 tests. `npm.cmd run check` passed. `docker run --rm --network none <disposable-service-image> npm test` passed 162 with the single platform skip described above.

Final runtime validation used `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All` on a clean archive of `a21b73b` (Git tree `8822ca225e321731be22d536a5a01e46e2bb9964`). The isolated project was `mtval-20261226001248-c3a987`.

- Clean install, strict checks, production build, Windows unit suite (154 passed, nine platform skips as above) and guard self-test (40/40) passed.
- The same ten integration suites passed 118/118, including the two additional regressions. The 100,000 synthetic files took 329.937 s on the first scan and 56.675 s on rescan. Peak RSS was 321 MiB with no measured heap growth.
- The seed, 13/13 Playwright workflows, restart persistence and teardown all passed. No integration or browser suite was skipped. No project resources remained. The three full runs measure different revisions and host load. They establish no NAS performance guarantee.
- `git diff --check` and the local link check passed. The only subsequent change is this progress record. Migration, rollback, limits and next steps are unchanged. The final PR should carry the independent verdict and CI status for its exact head. Owner acceptance and merge are still required.
