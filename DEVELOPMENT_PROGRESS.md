# Production readiness work log

## 25 December 2026 | Merged

The owner merged [PR #19](https://github.com/jlicata89/manga-tracker/pull/19) as `07f0834` after [Claude's review of `b02b32f`](https://github.com/jlicata89/manga-tracker/pull/19#pullrequestreview-6471434480). All three full validation runs and the reviewer's run passed. The earlier resume instructions below describe the pre-merge work. Use [AGENT_PROGRESS.md](AGENT_PROGRESS.md) for current status and [publisher operations](docs/provider-policies.md#investigate-a-delayed-publisher-sync) for ASTRA-REVIEW-010.

## 20 December 2026 · Discovery and baseline

Branch `development/astra-production-readiness` was created at `170c97cfae217160b92fd330b9006bf907817c90` (PR #17). After the baseline it fast-forwarded to verified main `0c86ff2d862fa66b869890da82224c2140850eb6` (PR #18, acceptance documentation only). The original checkout on `docs/manga-008-acceptance` and both untracked files there are outside this worktree. This is maintenance of shipped or merged functionality during Phase 3. Independent review and owner acceptance are pending.

The owner accepted the standalone Phase 2 calendar on `cfce5c3`. MANGA-003, 004 and 008 have merged. The import plan gate stays closed. No real calibration, file writes, live library, deployment or merge are part of this run. Issues #7 and #8 require separate activation in order. Issue #9 requires owner-held source access. Issue #11 concerns the retired Software Factory workflow.

Baseline command in the new worktree was `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All`. Install, check, build and guard (40/40) passed. Unit had 141 passes, 1 Windows permission skip, 0 failures. Integration passed 83/83 in `mtval-20261220173406-26d97a`. All 9 browser tests, restart persistence and clean teardown passed. The 100,000-file first scan took 261.365 s and the rescan took 63.222 s, peak RSS 319 MiB, heap growth 0 MiB. Host Node 26.12.1, npm 11.20.0, Docker 29.10.1, Compose 5.8.1, Linux Node 24 containers. `npm audit --json` reported eight affected nodes including one critical development dependency.

## Priorities and acceptance

| Priority | Work | Evidence required |
|---|---|---|
| P0 | Update vulnerable transitive dependencies within compatible ranges | Repeat audit, clean install and full checks |
| P0 | Protect admin sessions across password changes and prevent credential echoes in Comic Vine results and cache | Reject old credentials after rotation, retain normal sign-in and logout, test encoded echoes and validators |
| P0 | Protect scanner reconciliation and CLI intent | Repeated partial scans stay held until recovery or explicit acceptance. Invalid dry-run options cannot start scans |
| P0 | Preserve volume identity and manual tracking | Blank observations cannot erase volume identity. Conflicting publishers and invalid dates produce client errors |
| P1 | Make retry timing and manual sync history reliable | Test failed fetch spacing, invalid retry deadlines, deduplication and fresh queue identities |
| P1 | Account for new publisher identity disputes in matching | Old decisions fail on new evidence. Date-only differences stay separate |
| P2–P4 | Improve manual ISBN entry and calendar navigation and avoid redundant page loads | Browser regressions for pasted ISBNs, filter continuity and stale searches |
| P5 | Check Docker deployment, migration continuity and handoff | Full isolated run including benchmark, browser, restart and teardown, review the branch diff, prepare PR and independent review |

## Implementation and independent findings

- Updated the lockfile and scoped the semver override to BullMQ's exact pin. The repeat audit went from eight affected packages to four moderate entries in the Cheerio tree. See docs/KNOWN_LIMITATIONS.md.
- Bound sessions to the configured password, restricted APP_URL to HTTP(S), filtered request logs, protected search credentials and cache validators, guarded scanner reconciliation and tightened CLI validation.
- Kept manual conflicts transactional, rejected invalid dates and blank numbers, made sync history independent of Redis counters, applied publisher retry limits and exposed disputed identity evidence to matching. Added migration 017 after measuring the shared-ISBN query. Retained calendar controls in memory, aborted obsolete reads and covered manual entry and narrow widths.
- Initial candidate in `mtval-20261220174533-0b7a4e` passed static checks, 148 unit tests (one permission skip) and 90 integration tests. Playwright passed 12/13. The wrapped publisher select was never located, so restart did not run. Teardown succeeded.
- Claude Opus 5.5 independently reproduced the failure on the uncommitted snapshot in `mtval-20261220181537-4395eb`. Verdict **changes required**. The reviewer also reported that upgrading populated disposable data through 017 preserved the rows. The review did not cover the subsequent fixes or a commit. See REVIEW_HANDOFF.md for the disposition of findings 001 through 009.
- Resumed the same tree, checked the base, PRs and local diff, and corrected the selector to use the accessible combobox role. The focused browser run passed three times, including 390 and 768 pixels each time. Added log capture, bounded job sleeps, conflict deduplication, the new policy version and tests for partial publisher confirmations and repeated holds after interrupted first scans.
- On 20 December EST the approved Seven Seas adapter read its two public tables into an ephemeral cache after the policy check. It returned 368 current and 352 archive candidates, 720 distinct product/format pairs, with no database writes. Other external checks remain gated.

## Resume

Check `git status -sb`, `git worktree list`, `git log --oneline 0c86ff2..HEAD` and the PR checks and reviews before editing. The authoritative branch is in `.local/astra` locally. Preserve the main checkout and helper worktrees. Read AGENTS.md and docs/validation.md. Use the designated account with no live mounts. The corrected tree passed the full suite. For the final documentation commit and PR, resolve the current SHA with `git rev-parse HEAD` and compare it to `gh pr view development/astra-production-readiness --json headRefOid,baseRefName,url`. Check the PR for the three consecutive post-commit runs and CI before repeating validation. If interrupted, resume the first incomplete run only after verifying there is no active validation. Treat any failure as open until reproduced and corrected. Re-review the exact head with Claude Opus 5.5 or the owner. Owner approval is still required before merge or deployment.

## Verified changes

| Commit | Scope |
|---|---|
| b51590c | Dependency lock and scoped override |
| fe13310 | Session rotation, origin and API logs |
| 6d63ff1 | Catalog input and rollback |
| 97b82c9 | Manual sync identity |
| 3ccc514 | Provider credential and retry handling |
| 14985b6 | Scanner holds and CLI |
| ff6f199 | Migration 017 and predicate test |
| 3570461 | Disputed identities and scoring policy |
| c27265d | Calendar navigation, manual drafts, cancellation and responsive tests |

All changed runtime files, dependency manifests, migrations and tests were byte-compared with the passing corrected copy before committing. The source head is `c27265d435998aeba27aba7d37c9c4958348e5f9`. The final documentation commit adds the report, handoff, work log, architecture, plan, upgrade notes and progress record.

## Command and evidence record

- Ran `npm.cmd audit --json` before and after dependency resolution. Both audits exited 1. The first had eight affected packages, the last had four moderate entries. Used `npm.cmd update cross-spawn semver minimatch bullmq --package-lock-only --ignore-scripts --no-audit --no-fund`, then `npm.cmd update semver --package-lock-only --ignore-scripts --no-audit --no-fund` with a narrowly versioned override after an initial override conflict. No forced audit fix.
- Ran `node node_modules/typescript/bin/tsc --noEmit` and `node --import tsx --test tests/provider.test.ts` during recovery. No compiler diagnostics and 10/10 tests passed.
- After two local server readiness attempts ended before test execution, started the isolated web build on loopback port 3288 with a Node child process. `node node_modules/@playwright/test/cli.js test tests/phase2-acceptance.e2e.ts -g "long publisher names" --repeat-each=3` passed 3/3 in Edge with mocked catalog routes.
- Used `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All` for the baseline, first candidate and corrected snapshot. The runner installs with `npm.cmd ci --no-audit --no-fund`, runs `npm run check`, `npm run build`, `npm test`, Compose guard, build, migrations, health, seven integration suites including the full scanner benchmark, synthetic seed, Playwright, recreation, persistence and teardown.
- Corrected project `mtval-20261221012233-f840d1` passed in a clean temporary copy with npm cache preference. Static checks passed. Unit 149 passed, one Windows unreadable-directory permission case skipped, zero failed. Guard 40/40. Integration 91/91. Playwright 13/13 in 14.8 s. Ownership and following survived recreation. Teardown passed. Benchmark 100,000 files, 205.600 s initial, 34.742 s incremental, 327 MiB peak RSS, 0 MiB measured heap growth. See DEVELOPMENT_REPORT.md for baseline comparison.
- The synthetic index experiment used a network-disabled, disposable `postgres:17-alpine` with tmpfs. An initial pg_ctl quoting error stopped before measurement. Using `pg_ctl -D /var/lib/postgresql/data -o -k/tmp -w start` allowed the before/after EXPLAIN in DEVELOPMENT_REPORT.md. No live data was accessed.
- The separate live check used `PUBLISHER_SOURCES=seven-seas` with `node --import tsx --input-type=module -`, the normal createPublishers adapter, a Map cache and getCalendar over both listed pages. No other live collector was enabled.

## Upgrade and outstanding work

Migration 017 is additive. Back up first and allow for a write lock. Keep the index on rollback, keep both volumes and see README.md for sign-in and password reuse risks. Rematch stale records. The new provisional scoring policy prevents mixing evidence definitions. No calibration was demonstrated. Four moderate npm entries, authorized access under #9, owner decisions on session hardening and policy version, post-merge helper cleanup and the exact-head review remain open. No owner acceptance, merge or deployment is implied.
