# Manga Tracker production readiness report

20 December 2026 (US Eastern) | `development/astra-production-readiness` | base `0c86ff2`

## Executive summary

The existing self-hosted calendar worked on a clean Docker deployment. The main risks were at transitions between states. Password changes left sessions usable, repeat scans could turn an incomplete mount into apparent file losses, an empty Redis instance could reuse job IDs from restored history, and contradictory listings could escape a matching review. This branch addresses those failures while keeping the current stack, application boundaries and read-only library policy. A public Seven Seas check succeeded. Production deployment, independent approval of the final commit and owner acceptance remain outstanding.

## Initial assessment and scope

PR #18 documented the owner merge of MANGA-008 in PR #17. The installed baseline already provided a real release calendar, series and edition detail, manual status, follow and edition preferences, publisher sync, manual releases, read-only archive inspection and scanning, and provisional matching. Refreshes preserve user-controlled tracking. Release claims already retain provenance, partial dates and changes. Outages leave the stored catalog available. The run keeps these contracts.

The Fastify API, Next.js frontend, BullMQ worker, PostgreSQL and Redis remain separate. Compose exposes the web service on loopback, runs migrations before startup and mounts no library by default. Health checks, restart persistence and synthetic test seeding are exercised in isolation. The Windows runner includes the scanner benchmark and matching suites beyond the smaller Linux Verify workflow. No CI gates or live configuration were changed. Retain database and queue storage across recreation on Unraid. The owner still needs a separate backup restore drill and NAS checks under the delivery plan.

## Changes and remaining risks

| Area | Failure addressed | Verification or limit |
|---|---|---|
| Admin access | An old cookie survived a password change. Session lookup now uses a password-keyed HMAC over a random token. Only HTTP(S) origins are accepted. | Login, different password, logout, invalid origin and log-capture tests. One-time sign-out on upgrade. |
| Privacy | Request URLs could include private searches. A reflected Comic Vine credential could be returned or stored as a validator. | API logs use route templates and redacted prefixes. Fixtures exercise raw, percent and JSON escapes, 304s, legacy cache reads and robots. Existing backups and proxy logs are outside these controls. |
| Catalog | A blank number could affect volume identity, year zero reached PostgreSQL and conflicting publishers raised a server error. | Reject invalid input with 400. Publisher collision returns 409 and rolls back a tentative publisher, leaving ownership and follows intact. No existing release ID is claimed for a series-only collision. |
| Jobs and transport | Numeric job IDs could collide after restoring history. Failed connections could avoid spacing. Bad retry headers could cause immediate or invalid retries. | UUID per manual sync with per-source deduplication. Preserve scheduled ticks, cached responses and absolute backoff. One-minute invalid-header fallback. Bound long job sleeps to 24 hours by default and recheck before any fetch. |
| Scanner | Repeated incomplete scans could count newly indexed files toward the denominator and clear a mass-disappearance hold. Misspelled dry runs could start real scans. | Test repeated and interrupted scans, explicit acceptance, invalid CLI arguments and positive finite hash rates. No file writes. |
| Matching | Listing disputes outside canonical metadata were invisible to the reviewer. | Identity disagreements now affect the source gate and evidence fingerprint. Repeated evidence stays stable. Dates alone do not block identity. A clean observation omitting ISBN or number cannot resolve that field. |
| Calendar | Navigation lost filters, older reads continued paging and long values could overflow. LAN draft creation required a secure-context API. | Workspace state survives detail navigation. Obsolete reads abort. Tests exercise 390 and 768 px, stable retry IDs without randomUUID, and pasting spaced or hyphenated ISBN-13 values. |

The calendar keeps filters in memory until reload or sign-out. It still fetches the whole selected range in pages, so very large owned lists warrant measurement before changing the API. Sorting, release precision, status, source links, cover references and missing-volume preferences keep their existing rules. There is no new reading tracker, notification delivery, general import/export system or staged library writer.

## Publisher evidence

On 20 December EST the allowlisted [Seven Seas listing](https://sevenseasentertainment.com/release-dates/) and [archive](https://sevenseasentertainment.com/release-dates/archive/) were read once through the real adapter with an empty in-memory cache. The [robots policy](https://sevenseasentertainment.com/robots.txt) restricted administration paths. No linked general site terms or published rate limit were identified in the access check. The adapter checked robots and spaced requests. No book pages, images or library files were fetched.

| Source | Evidence this run | Boundary |
|---|---|---|
| Seven Seas current | 368 rows dated 2026-12-22 to 2027-06-22, 105 excluded | Parsed at 01:26:07 UTC on 21 December |
| Seven Seas archive | 352 rows dated 2026-06-16 to 2026-12-15, 121 excluded | Parsed at 01:26:10 UTC on 21 December |
| Kodansha | Fixture coverage. Prior live HTTP 403 remains unresolved. | Needs approved working access. No bypass or retry of denied endpoints. |
| VIZ | Synthetic distributor ONIX 2.1 including withdrawal and conflicting deliveries | Requires licensed US file. Website indexing disabled pending written consent. |
| Comic Vine | Synthetic supplemental volume search, cache, errors and quota | Live verification needs an authorized key. Manual attribution only. |
| Yen Press, Dark Horse and other planned sources | No live verification | Disabled or unimplemented pending access and scope decisions. |

The two live tables yielded 720 distinct product/format pairs, all classified as print with ISBNs. These are parsed observations only. They establish neither completeness nor digital coverage. The check wrote nothing to the catalog. Date precision, contradictory observations, replays, cancellation fixtures and outage handling were tested separately on isolated data.

## Dependencies and security decisions

`npm audit --json` reported eight affected packages initially (one critical development dependency, one low and six moderate). Compatible updates to cross-spawn, minimatch and its helper, and semver with a scoped BullMQ override left four moderate entries, all in the Cheerio tree. The audit still returns 1. The adapters use code-defined selectors. Avoid a forced downgrade. [Known limitations](docs/KNOWN_LIMITATIONS.md) tracks the parser advisory and when to remove the override.

No new secret is required. Anyone with both a session token and database digest could check password guesses offline. Use a high-entropy random administrator password and secure backups. Changing the password and recreating the API invalidates existing cookies under that configuration. Reverting the password or API within seven days could reactivate unexpired sessions. A separate session secret or revocation epoch is an owner decision.

## Database, performance and recovery

Migration `017_release_isbn_lookup.sql` adds a non-unique partial index on non-null ISBNs. It supports exact lookup and the existing per-candidate count of other releases sharing the ISBN. It leaves ambiguous and missing ISBNs intact. The test checks validity, predicate and non-uniqueness after repeated migration. The independent reviewer separately reported unchanged data after an upgrade of a populated test database.

A disposable PostgreSQL 17 instance with no network and a temporary filesystem held 50,000 synthetic ID/ISBN rows including shared and null values. For 400 candidate rows, `EXPLAIN (ANALYZE, BUFFERS)` changed from 400 sequential subscans, 138,000 buffer hits and 3023.658 ms including JIT to 400 index scans, 900 hits, two reads and 0.786 ms. This measures one simplified lookup. It does not estimate overall API latency, NAS speed or concurrent write cost.

Before deployment, back up PostgreSQL, retain existing images and schedule a quiet period. The transactional index build can block writes and a large catalog could exceed the migration statement timeout. If startup fails, inspect the migration log and database load before retrying. Do not edit recorded migrations. Revert to previous images with volumes and the additive index intact if needed. Restore backups to a separate instance for inspection. Check service health, sign-in, calendar, tracking and job history after an upgrade. Rematch records reporting `stale_evidence`. Old decisions, labels and models stay stored. The new scoring policy isolates changed evidence from older calibration runs. Automatic approval remains unavailable without demonstrated calibration and the import gate remains closed.

## Validation and next steps

See [the work log](DEVELOPMENT_PROGRESS.md) for the complete command record and [the review handoff](REVIEW_HANDOFF.md) for failure reproduction, remaining questions and acceptance gates.

| Check | Baseline | First corrected full run |
|---|---|---|
| Install, strict TypeScript, ESLint, Prettier, production build | Passed | Passed |
| Host unit tests | 141 passed, 1 skipped | 149 passed, 1 skipped |
| Compose isolation guard | 40/40 | 40/40 |
| Seven integration suites | 83/83 | 91/91 |
| Playwright | 9/9 | 13/13 |
| Forced restart, ownership and follow, teardown | Passed | Passed |
| 100,000-file first scan / rescan | 261.365 s / 63.222 s | 205.600 s / 34.742 s |
| Peak RSS / measured heap growth | 319 MiB / 0 MiB | 327 MiB / 0 MiB |

Windows could not revoke directory permissions for one unit test. The initial implementation candidate also failed one new browser locator and skipped restart. The corrected run used the accessible role, preserved both widths and overflow assertions and completed the suite. Timings vary with disk cache and host load. Treat the scanner numbers as run observations.

1. Re-review the exact PR head, particularly session semantics, optional-field disputes, long publisher cooldowns, migration timing and scanner holds. Resolve any new blockers before owner review and merge.
2. Recheck the four moderate npm entries as compatible releases become available. Complete authorized upstream checks under #9 when access is available.
3. Obtain owner decisions on the proposed scoring policy, separate session revocation, real labels and the disabled exact-ISBN rule. The next planned implementation is the separately authorized staged importer (#7), followed by #8. Later restore, NAS and notification work remains gated.
