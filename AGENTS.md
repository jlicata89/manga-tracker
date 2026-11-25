# Manga Tracker development

This project is configured for autonomous development using Software Factory.

## Software Factory Integration

**Repository configuration:** `.factory/config.json` enforces the following policies:

- **baseBranch:** main
- **requireHumanMerge:** true — All pull requests require human review and approval before merging
- **publish:** manual — Pull requests are created but not automatically merged
- **maxImplementationAttempts:** 5 — Each task allows up to 5 implementation runs with feedback between retries
- **maxReviewAttempts:** 3 — Independent review runs on each implementation
- **maxReviewFixAttempts:** 2 — Additional attempts allowed for structured review fixes

Factory-driven work creates feature branches and pull requests, leaving all merge decisions to the repository owner.

## Project Status

- **Phase 2 (Calendar):** Completed and verified with live Seven Seas data, full test coverage, and Docker deployment
- **Phase 3 (CBZ file scanning):** Ready for factory implementation after Phase 2 merges
- **Build, test, and verification:** All commands are deterministic and reproducible on fresh worktrees

## Key Architecture

- **Frontend:** Next.js 16, React 19, TypeScript
- **Backend:** Fastify 5, Node.js 24
- **Database:** PostgreSQL 17 with versioned migrations
- **Queue:** Redis 7 with BullMQ 5
- **Testing:** 26 unit tests, 4 integration suites, 2 Playwright workflows
- **Deployment:** Docker Compose with isolated services

## Implementation Guidelines

1. **Read first:** MANGA_TRACKER_AGENT_SPEC.md, ARCHITECTURE.md, IMPLEMENTATION_PLAN.md
2. **Update tracking:** Record all changes, failures, and verification results in AGENT_PROGRESS.md
3. **Validate thoroughly:** Run npm run check, npm test, and full Docker integration tests
4. **Preserve state:** Manual ownership and follow tracking remain unchanged by publisher syncs
5. **Phase gates:** Complete Phase 2 before starting Phase 3 work
6. **Safety first:** Defaults to read-only for file scanning; requires >0.95 confidence for automatic matching

## Testing and Validation

```powershell
# Full validation sequence
npm ci
npm run check    # TypeScript, ESLint, Prettier
npm run build    # Next.js compilation
npm test         # 26 unit tests

docker compose up -d --build --wait
docker compose exec -T api npm run seed
docker compose exec -T api node --import tsx --test `
  tests/database.integration.ts `
  tests/calendar-api.integration.ts `
  tests/job.integration.ts `
  tests/worker-health.integration.ts
docker compose down --volumes
```

## Pull Requests

1. Use GitHub CLI: `gh pr create --base main --head <feature-branch>`
2. Include tests performed, results, known limitations, and outstanding work
3. Verify the PR with: `gh pr view`
4. **Merge only after owner approval** — Factory cannot auto-merge (requireHumanMerge: true)

## Security and Isolation

- Docker integration tests use isolated PostgreSQL schemas
- Each factory worktree gets a fresh Git clone
- Publisher sync does not modify manual ownership
- File scanning defaults to read-only
- Production data remains protected from factory test runs
