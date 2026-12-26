# CBZ inbox and import review (MANGA-009)

The importer reads CBZs from registered inboxes and records each job in PostgreSQL. The default configuration has no mounts, no inbox schedule, no file writes and no automatic approvals. A dry run records scans, matches, selections, previews and audit history. Originals stay in the inbox indefinitely, even after a successful import. Manual ownership and follow settings stay independent.

## Try a read-only inbox

Use a disposable checkout and Linux containers. Choose an unused Compose project, image tags and loopback port. Start with a clean shell so inherited environment variables cannot override the demo settings. Keep all production data, credentials, mounts and services out of this project.

1. From the repository root, create two empty directories named `.local/import-demo/inbox` and `.local/import-demo/output`. The container's unprivileged `node` user needs read and directory traversal access to both.
2. Create `.local/import-demo.env` with the settings below. Add `POSTGRES_PASSWORD` and `ADMIN_PASSWORD` on separate lines with different fresh random values of at least 24 URL-safe characters each. Keep this file private. Blank connection overrides select the project's own PostgreSQL and Redis containers.

```dotenv
APP_URL=http://localhost:3275
WEB_PORT=3275
DATABASE_URL=
REDIS_URL=
PUBLISHER_SOURCES=
COMICVINE_API_KEY=
LIBRARY_SCAN_INTERVAL_MS=
```

3. Save this overlay as `.local/import-demo.yml`. Compose resolves the bind sources relative to the first Compose file at the repository root. Both services see exactly the same paths. Both mounts are read-only, and a missing host directory stops startup. Use the demo environment file from step 2. The repository's sample environment can enable publisher fetches.

```yaml
x-import-env: &import-env
  IMPORT_OUTPUT_ROOT: /demo/output
  IMPORT_WRITE_ENABLED: "false"
  IMPORT_AUTO_APPROVE: "false"

x-import-mounts: &import-mounts
  - type: bind
    source: ./.local/import-demo/inbox
    target: /demo/inbox
    read_only: true
    bind: { create_host_path: false }
  - type: bind
    source: ./.local/import-demo/output
    target: /demo/output
    read_only: true
    bind: { create_host_path: false }

services:
  migrate:
    image: mt-inbox-demo-service:local
  api:
    image: mt-inbox-demo-service:local
    environment: *import-env
    volumes: *import-mounts
  worker:
    image: mt-inbox-demo-service:local
    environment:
      <<: *import-env
      IMPORT_INBOX_INTERVAL_MS: "60000"
    volumes: *import-mounts
  web:
    image: mt-inbox-demo-web:local
```

4. In PowerShell, build the two images, start the isolated services, load the synthetic catalog and register the inbox once. Verify that the listed root has kind `inbox` and is enabled.

```powershell
$importDemoArgs = @(
  '--project-name', 'mt-inbox-demo',
  '--env-file', '.local/import-demo.env',
  '-f', 'docker-compose.yml',
  '-f', '.local/import-demo.yml'
)
docker compose @importDemoArgs build api web
docker compose @importDemoArgs up -d --no-build --wait
docker compose @importDemoArgs exec worker npm run seed
docker compose @importDemoArgs exec worker npm run library -- add-root demo /demo/inbox --kind inbox
docker compose @importDemoArgs exec worker npm run library -- roots
```

5. Place a synthetic `Example series Vol. 1.cbz` containing one original test image in the demo inbox. Allow at least two completed scans. Expect `STABILIZING` and then `NEEDS_REVIEW`. Follow the review steps below through preview. With the seeded release selected, the default preview proposes `Example series - 1 [print].cbz`. The output directory should remain empty.
6. Stop the demo with `docker compose @importDemoArgs stop`. This preserves the demo volumes and files.

## Review a job

Use an HTTP client with a cookie jar against the web origin, `http://localhost:3275` for the demo. Prefix these paths with `/api/v1`. Send JSON and the exact web `Origin` on every POST, including login. Sign in with `POST /login` and `{"password":"<demo admin password>"}`. Retain the `mt_session` cookie privately. The authenticated `GET /openapi.json` describes the contracts.

1. Optionally request a scan with `POST /inbox/reconcile` and `{}`. The `202` response identifies the queued reconciliation. Concurrent requests may share it. Find individual import IDs with `GET /inbox/jobs` or filter by one state, for example `GET /inbox/jobs?status=STABILIZING`.
2. Use `GET /reviews?status=open` for review, quarantine and both failure states. Use `status=all` for the full history. Both lists accept `limit` from 1 to 100 (default 50) and an offset `cursor` starting at zero. Follow `nextCursor` until null. Refresh `GET /reviews/{id}` before acting.
3. For a `NEEDS_REVIEW` job, use its `fileId` with `GET /library/files/{fileId}/match`. Inspect the candidates, edition, format, evidence, source and conflicts. If necessary, use `POST /library/files/{fileId}/match` with `{"includeReleaseIds":["<release UUID>"]}` to score a manually found release. See [matching and calibration](matching-calibration.md).
4. Select a displayed candidate with `POST /library/files/{fileId}/match/selection` and `{"revision":3,"releaseId":"<displayed release UUID>"}`. Substitute the current **match revision** for 3. Include a fresh `Idempotency-Key` header. A selection binds to the reviewed file bytes and grants no permission to write files.
5. Read the job again. Send `POST /reviews/{id}/preview` with `{"revision":6,"collision":"review"}`, substituting the **job revision** for 6. The server computes the XML and filename. Clients cannot supply paths or XML. A successful preview advances the job revision and stores a manifest. Check `changes`, `releaseId`, `sourceSha256`, `destination`, `existingSha256`, `duplicate`, `blocked` and `skip`.
6. **Stop here in the demo.** A valid preview stays in review. Approval with writes disabled returns `409 dry_run`.

### Resolve collisions

Every change of policy requires another preview at the latest revision. No policy overwrites a file.

- `review` is the default. An occupied destination or duplicate requires a decision.
- `skip-identical` can reuse an existing output only if its hash matches a recorded import with the same release, source hash and proposed XML hash. A different existing output blocks approval.
- `keep-both` explicitly accepts a duplicate. If the base filename exists, the planner appends the job UUID before `.cbz`. An occupied alternate name blocks the plan.

### Decisions and replays

A preview records an audit event and advances the revision without an idempotency key. If its response is lost, read the job again to retrieve the preview. Use a fresh `Idempotency-Key` for each decision, such as a UUID. Import keys require 8 to 200 characters without spaces, other whitespace or commas. After a lost response, repeat the exact request with the same key to retrieve current job state. Reusing an import key for another action, revision or list returns `409`. On stale evidence or revision conflicts, reload the job and match, refresh the evidence, review the selection and preview again.

- On a separately authorized writable installation, `POST /reviews/{id}/approve` requires `{"revision":7,"confirm":true}` using the returned **preview revision**. Approval reserves the destination for worker processing. Poll the job for the outcome.
- `POST /reviews/approve-batch` accepts `{"items":[{"id":"<job UUID>","revision":7}],"count":1,"confirm":true}` with 1 to 20 distinct, individually previewed jobs and an exact count. Preserve order on replay. The database accepts all approvals together or rolls them all back. The worker publishes each file separately.
- `POST /reviews/{id}/reject`, `/ignore`, `/cancel` and `/retry` use `{"revision":7}` with the current job revision. Reject and ignore close a review as `CANCELLED`. Cancellation is final for that file and content hash. A later scan of unchanged bytes will not reopen it. Use retry instead of cancel when you want to resume the job. Cancel is available at safe checkpoints before committing. Retry after fixing the cause of a failure. This may restart stabilization, resume a staged attempt or reconcile an uncertain publication. A superseded job cannot replace the newer one.

## Configuration and limits

Pass importer variables directly to the indicated services in an overlay. The base Compose file does not forward them from an environment file. Numeric settings are integers up to 2147483647.

| Variable | Service | Behavior |
| --- | --- | --- |
| `IMPORT_INBOX_INTERVAL_MS` | Worker | Unset disables scheduling and watches. At least 1000 enables startup and periodic reconciliation. |
| `IMPORT_STABLE_SCANS` | Worker | Minimum and default 2 distinct completed scans. |
| `IMPORT_STABLE_MS` | Worker | At least 0, default 30000 milliseconds of stability. |
| `IMPORT_MAX_WAIT_MS` | Worker | At least 1000, default 86400000. A still unstable observation after this interval records `stability_timeout`. |
| `IMPORT_OUTPUT_ROOT` | API and worker | Absolute output directory required even for preview. |
| `IMPORT_QUARANTINE_ROOT` | API and worker | Optional separate directory for copies of invalid archives. |
| `IMPORT_NAME_TEMPLATE` | API and worker | Defaults to `{series} - {number} [{format}].cbz`. Also supports `{title}`, `{publisher}`, `{edition}` and `{releaseId}`. |
| `IMPORT_WRITE_ENABLED` | API and worker | Only literal `true` permits file mutations, including quarantine copies and recovery of pending writes. |
| `IMPORT_AUTO_APPROVE` | Worker | Off by default. Requires writes, demonstrated calibration, at least 0.95 calibrated confidence, all decision gates and a valid collision-free plan. |

The watcher treats notifications as hints. Periodic [scanner](library-scanner.md) traversals cover nested directories and missed events. Offline, partial or held scans do not advance stability. Changes to path, size, modification time or hash reset stability. A regular library scan alone does not drive intake. Retaining the same source bytes after completion does not enqueue a second import for that file.

Use canonical absolute Linux paths without symlinks. Keep every registered root accessible to both services, including disabled roots. Output and quarantine must be separate from one another and from all scanner roots. Keep sources and API mounts read-only. On an installation separately approved for writes, set `IMPORT_WRITE_ENABLED` on both services and grant write permission only on the worker's output and optional quarantine mounts. Keep the same absolute container paths and underlying directories for API and worker. Prevent other processes from modifying those directories. Bind aliases of subdirectories can hide physical overlap, so use independent directories on the host. Writable operation requires a private worker destination supporting hard links, Linux directory handles via `/proc/self/fd` and room for staged copies. Template expansion must yield a single safe CBZ filename of at most 255 bytes. In substituted values, the characters `:<>"?*|` become their Unicode fullwidth equivalents for the filename only. Path separators and invalid final names produce `invalid_destination_name`. The preview shows the exact result. ComicInfo retains the original punctuation. Unknown or invalid ComicInfo fields block a lossy rewrite.

Output remains separate from every registered scanner root, including library roots. This preserves read-only library operation. The worker checks for overlapping paths and aliases before writing. A missing registered mount, even an unrelated or disabled one, prevents a new preview or write because its identity cannot be confirmed. Restore the mount and retry. File-verified ownership of an output is outside this package.

A job lock serializes checkpoints. Long copies and metadata rewrites use private staging after releasing the scanner and catalog locks. Before linking, the worker rechecks the selected release, current match, source, destination and applicable calibration under lock. A slow mount can delay a job or batch. Transient database lock errors leave work retryable. A successful calibrated import records the decision and gates in the manifest and updates the corresponding match only if it is still current. It creates no manual selections, mappings or training labels.

## Publication and audit

A destination reservation protects each active name. For a new file the worker creates a private `.manga-import-<attempt UUID>` under the configured output and copies and hashes the original there. The ComicInfo writer preserves the compressed page data and order and refuses a lossy metadata rewrite. It synchronizes the result and verifies archive contents before publication. Original and destination can be on different volumes.

Node's rename can replace a file that arrives just after the final check. The importer implements a no-replace move by linking the verified inode to the final name, syncing the directory where supported and removing the private name after database confirmation. Readers see a complete file or no new file. If a competing file wins, the link fails. A filesystem without hard links cannot publish imports. The private stage can temporarily share the final inode, so never edit a staging file.

For a reviewed job, inspect its timeline in a read-only database session. Replace the placeholder with the job UUID returned by the API.

```sql
SELECT id, actor, action, after_json->>'state' AS state,
       after_json->>'revision' AS revision, after_json->>'error' AS error
FROM audit_events
WHERE entity_type = 'import_job' AND entity_id = '<job UUID>'
ORDER BY id;
```

Each state change and its event commit together. The manifest includes the source hash, selection and evidence revision, destination, collision decision, XML digest and field changes after preview. The worker records the expected output SHA-256 before publishing. Restrict access to job and audit records because they can contain file names and metadata.

## Recovery and rollback

Inspect `state`, `revision`, `attempts`, `errorCode` and `manifest` in the job report. Quarantined jobs record the archive problems. Without a configured writable quarantine the original remains in place. With writes and a quarantine root the worker can also create a verified `.manga-quarantine-<job UUID>.bin` copy during validation, before any match approval.

After interruption, leave the original, output and `.manga-import-*` directories intact. Restore the same mounts and database. A writable worker with an output root checks for recovery on startup and every five seconds even when discovery is off.

| What you see | What to do |
| --- | --- |
| `COMMITTING` or `commit_pending` | Let the worker check the final name against the staged inode and planned digest. If the mount failed, restore it before retrying the same job. Keep its reserved name. |
| `NEEDS_REVIEW` after an approval | Check for a foreign file, a missing source or registered mount, or a stale decision. Review the current match and generate a fresh preview before approving again. |
| `FAILED_RETRYABLE` | Check space, permissions and mount identity. The worker waits at least ten seconds between automatic retries and stops at three attempts during transfer. Explicitly retry the same job once the cause is fixed. |
| `manifest.cleanupWarning` | The worker could not safely remove a private attempt. A missing marker or unexpected files stop cleanup. Keep the files and journal intact for owner review. |
| `FAILED_PERMANENT` | Investigate the recorded error. For a stability timeout, wait for the delivery to finish before requesting new observations. |

To suspend imports, stop the worker and disable file writes on both services before restarting. Unset the monitor interval to stop automatic discovery. Inspect pending jobs before re-enabling writes. Migration `018_import_jobs.sql` adds the journal and action keys. Preserve those tables, `audit_events` for `entity_type = 'import_job'`, the queue and all files during an application rollback. The job references the original reconciled file, scan and release. Move reconciliation preserves that file ID. Jobs, referenced scans, audit events and action keys have no automated pruning. Plan database storage accordingly. Reverting an image does not undo published files or cancel pending approvals.
