# Manga Tracker
Browse English manga release dates and track the editions you own. The release calendar runs independently of a file library. Phase 1 passed its Docker acceptance checks. The Phase 2 calendar is verified against live Seven Seas data. It also supports manual entry, a Kodansha adapter, authorized VIZ distributor files and optional Comic Vine series search. See [the handoff](AGENT_PROGRESS.md) for verified coverage and source outages.

## Start locally
Use Docker Engine with Compose. The images supply Node.js 24, PostgreSQL 17 and Redis 7. Development outside containers additionally requires Node.js 24 and npm.

1. Copy `.env.example` to `.env` if the local file does not exist.
2. Set `POSTGRES_PASSWORD` to a random URL-safe string and `ADMIN_PASSWORD` to a distinct password of at least 16 characters. To generate each value locally, run `node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"`. Keep the file private.
3. Run `docker compose up -d --build --wait`. Compose runs pending migrations before starting the API and worker.
4. Open [Manga Tracker](http://localhost:3100) and sign in with `ADMIN_PASSWORD`. The worker schedules its first publisher sync automatically. **Sources** shows the last successful fetch and any failure. **Sync now** queues another check using the publisher cache.

## Upgrading an existing installation

Back up PostgreSQL and keep the old image versions. Use `docker compose up -d --build --wait` so migrations finish before the API and worker start. Migration 017 adds a non-unique partial ISBN index. It keeps duplicate and missing ISBNs and does not rewrite release records. Schedule the upgrade during a quiet period because index creation can block writes. Check service health and sign in again after the upgrade.

All sessions issued before this update stop working. Changing `ADMIN_PASSWORD` and recreating the API also requires a new sign-in. Use a fresh random password each time. Restoring an older password or rolling back the API can restore access through unexpired sessions issued under that configuration. Sessions expire after seven days. A rollback can use the previous images with the extra index in place.

[Matching](docs/matching-calibration.md) now considers unresolved publisher identity disputes. Rematch a file if a decision reports `stale_evidence`. Previously saved selections and labels are retained. The scoring policy has a new version and needs its own calibration. Automatic imports remain disabled.

## Inbox imports

Migration 018 adds import jobs and decision keys. [Set up an inbox and preview an import](docs/importer.md) with the authenticated API. The default stack mounts no inbox or output directory. Discovery, file writes and automatic approval each require explicit configuration. With writes disabled you can still review matches and preview proposed ComicInfo changes and name collisions against a read-only destination. Originals stay in the inbox. Importing a copy never changes follow or ownership records.

## Use the calendar
- Choose Agenda, Month or Week. Search by title or filter by publisher, format, followed series, ownership, recent discoveries or rescheduled dates. Select a date with **Go to date**. Busy grid cells open the full day's releases. Returning from a volume keeps the period, view and filters until you reload or sign out.
- Open a volume to see its edition, date, ISBN, publisher link, observed claims and date changes. When a publisher assigns or clears a date, the undated side of the change reads **Date pending**. Use **Follow series** and **Manual ownership** to track it. The series page groups releases by format and edition. A followed series can specify the print/digital and edition preferences used to calculate missing volumes.
- **Add release** records a manual English publication, including an undated volume. You can paste an ISBN-13 with spaces and hyphens. If its identifiers conflict with an existing edition, the form keeps your entry and reports the conflict. Find undated records through **Series**. Searching a series by a former publisher title also finds its current name. The dashboard shows every upcoming release in the selected 7-, 30- or 90-day window.
- The calendar reads the stored catalog during source outages. Seven Seas covers its current table and recent archive. Kodansha supplies format badges where accessible. VIZ website indexing requires permission. An authorized Simon & Schuster ONIX file can supply VIZ metadata through the [optional read-only feed](docs/additional-source.md). See [source policies](docs/provider-policies.md) and [known limitations](docs/KNOWN_LIMITATIONS.md).

## Configuration
The default web port is 3100 and is bound to loopback. If you change it, update both `WEB_PORT` and the exact browser origin in `APP_URL`. Origin checks protect mutations. HTTPS origins use secure, HTTP-only session cookies. The API, database and Redis have no host port mappings.

`PUBLISHER_SOURCES` is a comma-separated list of enabled collectors, defaulting to `seven-seas,kodansha`. An empty value disables publisher jobs for offline use. The worker schedules publisher checks daily. `JOB_INTERVAL_MS` controls the database health job. `LOG_LEVEL` controls API logging. `DATABASE_URL` and `REDIS_URL` override internal connections. Set an authorized `COMICVINE_API_KEY` to enable optional supplemental series search. A saved link is independent of publication dates and edition ownership. See [Comic Vine configuration](docs/comicvine.md). The optional [read-only scanner](docs/library-scanner.md) requires separately configured roots and read-only mounts. Compose mounts no library by default.

Worker health checks run independently of publisher syncs. The job history retains the latest 100 completed or failed health checks. In **Jobs**, select **Publisher syncs** to see recent publisher runs and their warnings. A scheduled job waiting for a listing's cache to expire or a publisher's retry deadline shows its delayed state and resumes automatically. If a pause looks incorrect, [inspect the stored publisher deadline](docs/provider-policies.md#investigate-a-delayed-publisher-sync) before retrying. If a listing gives conflicting dates for one edition, the sync reports its identifier for reconciliation. An explicit Seven Seas novel or audiobook correction hides the edition from the calendar and preserves its tracking.

## Development and verification

The authenticated `/api/v1/openapi.json` document describes catalog and Comic Vine requests and responses. Completed publisher jobs retain the full list of reconciliation warnings, including the product identifiers to review.
The npm workspace uses Next.js, React, strict TypeScript, Fastify, SQL migrations with node-postgres, BullMQ and Playwright.

|Directory|Contents|
|---|---|
|apps/web|Calendar, tracking, series and source administration|
|apps/api|Authenticated REST API and OpenAPI at `/api/v1/openapi.json`|
|apps/worker|Durable sync and health jobs|
|packages/db|Schema migrations, catalog transactions, optional development seed|
|packages/providers|Publisher policies, validated edition records, parsers and HTTP cache|
|tests|Synthetic provider tests, isolated PostgreSQL tests and browser workflows|

For the full suite on Windows, follow [isolated validation](docs/validation.md). Use the manual test commands below only in a dedicated, disposable checkout and Compose project with synthetic credentials, publishers disabled and no library mounted. The normal Compose project name targets the installation.

```sh
npm ci
npm run check
npm test
npm run build
docker compose exec -T api node --import tsx --test tests/database.integration.ts tests/calendar-api.integration.ts tests/job.integration.ts tests/worker-health.integration.ts
```

Run browser tests against a test instance containing at least one dated release visible in the calendar. It temporarily follows a series and marks an edition owned, then restores the prior tracking choices. Install Chromium with `npx playwright install chromium`, then run `node --env-file=.env node_modules/@playwright/test/cli.js test`. Set `BROWSER_CHANNEL=msedge` to use installed Edge. CI disables live collectors and uses `docker compose exec -T api npm run seed` to add scheduled and cancelled fixture editions to its isolated database. The normal deployment never loads fixtures.

For UI hot reload inside the Compose network, run `docker compose run --rm --service-ports --volume ./apps/web/app:/app/apps/web/app web npm run dev -w @manga/web` after stopping the regular web service. Restore the production web process with `docker compose up -d web`.

## Operations and Unraid
Use a persistent Compose project directory on appdata storage. Keep PostgreSQL and Redis volumes across upgrades. `docker compose ps` shows container health. `docker compose logs --tail 60 worker api` shows diagnostics. `docker compose down` stops services and keeps named volumes. Deploy behind an authenticated HTTPS reverse proxy with the corresponding `APP_URL` when remote access is required.

Back up PostgreSQL with `docker compose exec -T postgres pg_dump -U manga -d manga -Fc -f /tmp/manga.dump`, then `docker compose cp postgres:/tmp/manga.dump ./manga.dump`. Store database backups and configuration privately. Restore into a separate database before switching over. Production restore drills and NAS-scale verification are Phase 4 work.

See [the specification](MANGA_TRACKER_AGENT_SPEC.md), [architecture](ARCHITECTURE.md) and [implementation plan](IMPLEMENTATION_PLAN.md) for phase gates.
