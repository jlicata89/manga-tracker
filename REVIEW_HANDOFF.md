# Independent review request for Claude Opus 5.5

## Target and objective

Assess the exact head of `development/astra-production-readiness` against `0c86ff2d862fa66b869890da82224c2140850eb6` on `main`. Verify the intended reliability fixes, identify regressions and return findings with severity, file, line, reproduction, impact and a verdict for that SHA. The previous independent verdict was **changes required** on an uncommitted snapshot. The initial tracked diff digest was `6a47e58101974dab6134d5f9bda704a04e000c03d8c259639eb98695b84d383c`. That snapshot is obsolete.

Use a separate, clean, detached worktree. From the repository root, inspect the active account and PR before creating it. Use a new directory if the example name is already in use.

```powershell
gh auth status
git status -sb
git worktree list
git fetch origin main development/astra-production-readiness
$pr = gh pr view development/astra-production-readiness --json url,headRefOid,baseRefName,headRefName | ConvertFrom-Json
$pr
if ($pr.baseRefName -ne 'main' -or $pr.headRefOid -ne (git rev-parse origin/development/astra-production-readiness)) { throw 'Recheck the PR target' }
git worktree add --detach .local/astra-final-review $pr.headRefOid
Set-Location .local/astra-final-review
git rev-parse HEAD
git diff --check 0c86ff2...HEAD
git diff --stat 0c86ff2...HEAD
git diff 0c86ff2...HEAD
```

Read AGENTS.md, MANGA_TRACKER_AGENT_SPEC.md, ARCHITECTURE.md, IMPLEMENTATION_PLAN.md, AGENT_PROGRESS.md and docs/validation.md. Inspect [the report](DEVELOPMENT_REPORT.md) and [work log](DEVELOPMENT_PROGRESS.md) as claims to test. Compare the PR SHA again before giving a verdict. Check CI and outstanding comments. Never merge, deploy, enable collectors, seed an existing installation or mount the real library for this review.

## Previous findings and proposed disposition

| ASTRA-REVIEW | Prior concern | What to verify |
|---|---|---|
| 001 P1 | Browser timeout stopped restart verification | In tests/phase2-acceptance.e2e.ts the select uses its accessible role and exact name. Both widths and both overflow checks remain. Inspect three consecutive full runs on one head. |
| 002 P1 | No commits, PR, report or authoritative progress | Confirm the pushed SHA matches the tested tree, all deliverables exist, generated files are excluded and the base is main. |
| 003 P3 | Duplicate observations and undocumented effect on stored matches | packages/matching/service.ts and score.ts, tests/matching.integration.ts, docs/matching-calibration.md. Replay the same contradiction under two parsers. Check one cited conflict, unchanged fingerprint, a blocked selection on new evidence and resolution only on clean confirmation. |
| 004 P3 | Upgrade sign-out missing from documentation | README.md, apps/api/auth.ts and app.ts, tests/calendar-api.integration.ts. Exercise rotation, old credentials, independent sessions, logout and invalid origins. |
| 005 P3 | Extreme Retry-After could park a job for years | packages/providers/transport.ts and tests/provider.test.ts. The implementation caps each job sleep at a configurable 24 hours by default, records the publisher deadline and checks again. It deliberately keeps the full HTTP embargo to honor publisher limits. Check 429/503 across a fresh transport, failed connection spacing and invalid crawl delays. |
| 006 P4 | Residual npm advisories and override lifetime | Inspect package.json, package-lock.json and docs/KNOWN_LIMITATIONS.md. Trace dynamic selector input, verify npm audit and decide whether any compatible update has appeared. |
| 007 P4 | Keying digests with the administrator password | No additional secret or epoch introduced. Assess the joint cookie and database exposure, password reuse and rollback risk. Owner decision pending. |
| 008 P4 | Missing context for unmatched routes | Check Fastify log capture, including the default 404 path. Expect route templates or a known prefix plus [unmatched], without cookie, query or arbitrary identifier. |
| 009 P4 | Temporary helper worktrees | Owner cleanup deferred until after merge. Preserve unrelated user work and review copies. |

## Additional inspection targets

- **Credential handling.** Inspect packages/providers/comicvine.ts, tests/comicvine.test.ts and docs/comicvine.md. Review raw, percent-encoded and JSON-escaped echoes, robot responses, validators, cache hits and failure messages. Use synthetic keys only. Legacy credentials outside the current key are beyond this filter.
- **Catalog and worker.** Review apps/api/routes.ts, packages/providers/index.ts, packages/db/catalog.ts, tests/calendar-api.integration.ts and tests/job.integration.ts. Verify invalid inputs cannot erase a volume number, a collision rolls back without a phantom publisher, and Redis counter resets cannot overwrite history. Check manual deduplication against a running worker and retries with a stable ID.
- **Database.** Inspect packages/db/migrations/017_release_isbn_lookup.sql and tests/database.integration.ts. In a disposable schema compare row identities, tracking, nulls and shared ISBNs before and after upgrading from 016, then rerun migrations. Consider index build blocking and the 15-second statement timeout. Retain the index if reverting images.
- **Library.** Review packages/library/cli.ts and scan.ts, tests/library-jobs.integration.ts, tests/library-scan.integration.ts and docs/library-scanner.md. Repeat the missing-path scenario with newly indexed additions on a held scan, an interrupted first scan and an explicit acceptance. Validate unchanged move and missing state on held scans. Check that invalid dry-run commands never create jobs.
- **Matching.** Inspect the SQL for source, product, format, recency, missing optional fields, null canonical values and date-only disputes. Confirm that policy `manga-008/provisional-2` cannot consume earlier calibration runs. No score threshold, exact-ISBN override, import gate or file-writing change was requested. Confirm this policy boundary with the owner.
- **Web.** Inspect apps/web/app/{admin,calendar,components,workspace}.tsx, client.ts, catalog.css and tests/phase2-acceptance.e2e.ts. Verify fresh results on return, cancellation across paginated reads, preserved controls, session reset, retry identity, accessible mobile controls and long titles. Check manual tracking mutations remain independent of read cancellation.

## Validation

Run only on the designated Windows validation account when no other local validation is active. Inspect Compose, available loopback ports, disposable project names, leases, isolated volumes, synthetic credentials and disabled collectors as described in docs/validation.md. Do not manually remove resources from other runs. Use the full 100,000-file benchmark.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All
npm.cmd audit --json
gh pr checks development/astra-production-readiness
```

Inspect each stage including skipped cases, queue replacement, fresh migrations, worker health, Playwright, forced recreation, tracking persistence and teardown. The prior browser failure can be isolated on a prepared disposable test stack with `node node_modules/@playwright/test/cli.js test tests/phase2-acceptance.e2e.ts -g "long publisher names" --repeat-each=3`. Do not substitute that for the full suite. The audit is expected to report remaining moderate dependencies. Record changes in results explicitly.

## Boundaries and decision

The live Seven Seas check is separate from automated acceptance. Issue #9 still needs owner-held access for other integrations. No physical-device, real NAS, real-label calibration, deployment or production restore was attempted. MANGA-009 (#7) and MANGA-010 (#8) remain gated. Identify any blockers and any owner decisions separately. A passing run alone cannot approve the branch. A new head needs appropriate re-review.
