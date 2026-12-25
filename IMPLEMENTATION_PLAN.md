# Delivery plan
Phase 2 is the first major user-facing milestone. Packages below specify module ownership, dependency, priority, complexity and executable acceptance. Status and verified checkpoints are in AGENT_PROGRESS.md.

|Phase / package|Depends on|Owner and deliverable|Priority / size|Acceptance and verification|Status|
|---|---|---|---|---|---|
|1 / 001a|spec|root config, docs, Docker networking, CI|P0/S|Validate Compose and lockfile|Verified|
|1 / 001b|001a|apps/api, web, worker; dashboard, admin access, durable scheduled health job|P0/M|Fresh Compose boot, health/readiness, job survives restart and dashboard accessible|Verified|
|1 / 002|001a|packages/db; versioned catalog, claims, manual state, optional fixture|P0/M|Apply migrations twice, check constraints and fixture isolation|Verified|
|1 / 005|002|packages/providers; typed results, transport/cache, health|P0/M|Fixture tests cover schema failure, cache, limits and retries|Verified|
|2 / 006|Phase 1 gate|provider-specific adapters, policies, release sync|P0/L|Inspect terms and robots, parse separate formats, test at least two releases per P0 source, run permitted live sync|Accepted (`cfce5c3`); Seven Seas live, Kodansha fixture/captured HTML (live HTTP 403), VIZ authorized-file fixtures|
|2 / 006A.1|002,005,006|api + worker; discovery, source claims, conflict/date history, tracking|P0/M|Repeat sync, preserve manual state, simulate source outage|Accepted (`cfce5c3`); live Seven Seas and isolated fixtures|
|2 / 006A.2|006A.1|web; month/week/list, details, search, filters, follow and ownership|P0/L|Browser test fresh empty install through follow/own/restart; compare publisher data|Accepted (`cfce5c3`); live Seven Seas, isolated fixtures and CI browser tests|
|2 / 007|005|Optional Comic Vine series search and manual source links|P1/M|Compare identity, test attribution, throttling, key absence and link persistence|Accepted as optional; fixture/API verified; live key pending|
|3 / 003|Phase 2 gate|comicinfo; safe archive inspection and metadata merge|P0/L|Check supported XML and ZIP limits, verify all page bytes and order|Merged (PR #15, `3271f2f`) after independent owner review|
|3 / 004|002,003|scanner; checkpoints, offline roots, deduplication|P0/L|Incremental scan, offline recovery, 100k synthetic paths|Merged (PR #16, `423138c`) after independent owner review|
|3 / 008|004,006|matching; ranked evidence, held-out calibration, review|P0/L|Confidence intervals and hard-gate fixtures in spec section 7|Merged by the owner (PR #17, `170c97c`, head `36a01d9`) after review. Not calibrated: automatic approval disabled|
|3 / 009|003,004,008|importer; atomic staging and recovery manifests|P0/L|Kill/restart, full disk, collision tests; original retained|Owner authorized [#7](https://github.com/jlicata89/manga-tracker/issues/7). Implemented on feature branch. Independent review and owner merge required|
|3 / 010|004,008,009,006A|web; library, reviews, dry-run, settings|P1/L|E2E review and approve with revision + idempotency checks|Gated|
|4 / 011|Phase 3|ops; backups, restore drill, security, benchmarks|P0/L|Restore to isolated DB, NAS dry run, measure 100k-file benchmark|Gated|
|4 / 012|011|integrations; optional Komga refresh and alerts|P2/M|Verify supported target and retry handling|Gated|

Provider adapters can proceed independently after 005 freezes the contract. UI and API work can proceed independently after agreeing request and response shapes. Assign a single owner to migrations and root configuration. Require package-specific verification before changing status.

## Verified milestone
Phase 2 was accepted by the owner on 29 November 2026 on the merged revision `cfce5c3`, after live deployment verification with Seven Seas data and CI on `main`, including automated browser tests ([owner decision](https://github.com/jlicata89/manga-tracker/pull/13#issuecomment-7398787062); details in AGENT_PROGRESS.md). The owner authorized Phase 3 on 3 December 2026: its packages proceed in dependency order (MANGA-003, 004, 008, 009, then 010), one at a time, each independently reviewed and merged by the owner before the next starts.

Phase 1 and the Phase 2 standalone workflow passed on the local Compose deployment. The final reviewed build passed 19 unit tests, three PostgreSQL/API/queue tests and four browser workflows. Source-specific access dependencies and the exact live verification result are recorded in AGENT_PROGRESS.md. Further live verification of optional feeds is independent of calendar operation.

The PR #1 review increment corrected six Phase 2 defects. The updated build passed 20 unit tests, six integration tests and six browser workflows. The open PR awaits automatic re-review. See AGENT_PROGRESS.md for the original review locations, upgrade behavior and verification commands.

Copilot's second review confirmed those six corrections. The next increment addressed five findings in catalog identity, publication status, worker health, retention and publisher retry scheduling. The verified build passed 20 unit tests, 12 integration tests and six browser workflows. The open PR awaits the next automatic review.

The third review increment corrected dated-preorder promotion and conflict observation times, retained full reconciliation warnings and published catalog and Comic Vine wire contracts. The verified build passed 20 unit tests, 17 integration tests, six browser workflows and the container restart check. See the third review entry in AGENT_PROGRESS.md for migration 009 and the pending automatic re-review.

The fourth review increment records changes to and from an undated release, checks both browser-test cleanup requests and verifies the existing ONIX 2.1 subject tags against the specification. The Docker build passed 21 unit tests, 18 integration tests, seven Playwright tests and the restart check. The fourth review entry in AGENT_PROGRESS.md documents migration 010 and the three dispositions for automatic re-review.

The independent review on `d1dcf09` produced 11 confirmed findings. The follow-up corrects manual-entry conflict reporting, publisher evidence and classification, title reconciliation, cache revalidation, job filtering, dashboard pagination and calendar fixture selection. Verification passed 25 unit tests, 26 integration tests, eight Playwright tests, a Docker upgrade and the restart check. AGENT_PROGRESS.md maps MT-01 through MT-11 to their regressions and describes migrations 011 and 012. The existing PR awaits automatic re-review.

## Production readiness maintenance during Phase 3

The owner merged [PR #19](https://github.com/jlicata89/manga-tracker/pull/19) as `07f0834` on 25 December 2026 after [independent review](https://github.com/jlicata89/manga-tracker/pull/19#pullrequestreview-6471434480) of `b02b32f`. The package covers password rotation and logging, dependencies, catalog input and publisher retries, scanner holds, disputed matching evidence, the ISBN lookup index and calendar navigation. The reviewed commit passed three consecutive full isolated runs and a separate reviewer run. See [the progress record](AGENT_PROGRESS.md) for follow-ups and [publisher operations](docs/provider-policies.md#investigate-a-delayed-publisher-sync) for the stored deadline procedure. This leaves the delivery sequence and all gated packages above unchanged.
