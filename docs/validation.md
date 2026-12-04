# Validation

`scripts/validate.ps1` is the repository's validation entry point. It runs locally under Windows PowerShell 5.1 and in CI.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate.ps1 -Stage All
```

| Stage | Work |
|---|---|
| `Static` | `npm ci`, `npm run check` (tsc, ESLint, Prettier), `npm run build` |
| `Unit` | `npm test` |
| `Integration` | Guard self-test, removal of abandoned validation projects, isolated Compose stack, all `tests/*.integration.ts` suites in the API container, synthetic seed, Playwright, restart persistence check |
| `GuardSelfTest` | Only the isolation guard self-test. Needs Docker Compose but starts no containers |

`All` runs `Static`, `Unit` and `Integration` in order.

Exit codes: `0` passed; `1` a validation command failed (a code or test problem); `127` an operational problem (missing tool, Docker unavailable, isolation not established, guard self-test failed, or the chosen web port held by another process). Exit code 127 means the environment needs attention, not the code.

Dependencies:

- Docker Desktop with Compose v2, for the Integration stage
- Node.js at `C:\Program Files\nodejs`
- the npm registry, for `npm ci`
- Docker Hub, for base images not already cached
- Microsoft Edge (or `BROWSER_CHANNEL`), for Playwright

A missing tool or an unreachable Docker daemon exits 127. An npm registry or Docker Hub outage during `npm ci` or the image build is reported as a validation failure (exit 1), because the script cannot tell it from a broken lockfile or Dockerfile.

The script resolves tools with `Get-Command`, which never searches the current directory.

## Credentials and the code under test

Validation commands, and the code they run, do not receive `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY` or any `Factory__*` orchestrator variable. The `gh` keyring login is not an environment variable, so code running as the same Windows user can still use it; only a separate account closes that.

`npm ci` install scripts, `npm run check`, `npm run build`, `npm test`, Playwright and `tests/restart.integration.mjs` all run from the checkout, on the host, as the current user. They receive `COMPOSE_PROJECT_NAME` set to the disposable project and a `DOCKER_HOST` that points at a pipe that does not exist, so a bare `docker` or `docker compose` fails instead of reaching the live `manga-tracker` project. This is defense in depth only: a process that names the real endpoint (for example `docker -H npipe:////./pipe/docker_engine`) still reaches the daemon, and nothing stops it reading files or using credentials the account can reach. Review must therefore cover changes to `package.json`, `tests/` and any file that runs during validation.

## Integration isolation

The script enforces isolation itself rather than trusting the checked-out compose file:

- Compose project `mtval-<timestamp>-<random>` with `--project-name`, which overrides `name: manga-tracker`. A bare `docker compose` command in any checkout targets the live `manga-tracker` project and its volumes.
- Image tags unique to the project. The live `manga-tracker-*:local` images are never rebuilt or retagged.
- A generated `--env-file` with random passwords. The checkout's `.env` is never read and inherited database, Redis and Compose variables are removed. Publisher collection and Comic Vine are disabled.
- Loopback web port chosen from 3200–3299. The host ports 3000, 3100, 5080, 5432 and 5433 are excluded.
- The checkout's `docker-compose.yml` is rendered once with `docker compose config --no-env-resolution`. Restart policies are set to `"no"`, so a stack left by a killed run does not return after a reboot.
- The rendered configuration is checked against an allowlist, and any key the guard does not know is rejected:
  - Only the project's own `default` network and named volumes called `<project>_<volume>`, with no `external`, driver or IPAM options, and no aliases.
  - No bind, pipe or undeclared mounts, `env_file`, secrets or configs.
  - No `network_mode`, `extra_hosts`, `dns`, `links`, `external_links`, `privileged`, `cap_add`, `security_opt`, `devices`, `pid`, `ipc`, `uts`, `cgroup`, `container_name` or `labels`.
  - Build contexts inside the checkout, Dockerfiles inside the context, the project's own image tags, and no build `network`, `ssh`, `secrets` or `additional_contexts`.
  - One published port: web on `127.0.0.1:<port>->3000/tcp`.
  - `DATABASE_URL` and `REDIS_URL` must point at the project's `postgres` and `redis`. No environment value may name the Docker host (`host.docker.internal`, `host-gateway`, the Docker pipe or socket). Publisher sources and the Comic Vine key must be empty.
- Every later Compose command (start, exec, restart check) receives the checked configuration on standard input with `--file -`. No file holds it, and the compose file is never read again, so test code cannot change what those commands act on.
- Before any of this, a guard self-test renders a fixed fixture through the real `docker compose config` in 40 cases (one safe baseline and 39 unsafe overrides), and asserts exit code 127 and the expected reason for each rejection. If any case is wrong, the stage stops as operational.
- Teardown reads no compose file. It removes the containers, networks and volumes labelled with the project (a volume only if its name also starts with `<project>_`), then the two image tags, and reports leftovers. A volume of any other project is never removed, even if the compose file names it.
- Steps share a 22-minute budget (`-BudgetMinutes`) and teardown has 5 minutes of its own, so a run finishes within 30 minutes. If the process is killed anyway, its `finally` block does not run; the next Integration run removes what it left. See [Stale cleanup](#stale-cleanup).
- The restart check's marker `.local/restart-check.json` is removed before `mark` and during teardown, so an interrupted run cannot fail every later run in the same checkout.
- If the stack fails to start while another process holds the chosen port, the stage exits 127 instead of reporting a code failure.

Containers can still reach services published on the host, such as the PostgreSQL that listens on `0.0.0.0:5432`, from application code that hardcodes an address. The guard checks configuration, not application code.

Untagged images and build cache from validation builds are not pruned. Docker offers no prune limited to one project, and a global prune would remove other projects' data.

### Stale cleanup

Each Integration run takes a lease before it creates anything. It opens `%TEMP%\mtval-leases\<project>.lease` with no sharing, and keeps it open until its teardown has finished. Windows closes the handle when the process exits for any reason, including a caller killing the process tree. So the lease shows whether the run that owns a project is still running. The lease file is deleted once nothing of the project remains, and kept while leftovers exist.

At the start of each Integration run, the script finds every validation project other than its own, by Docker label, `mtval-*` image tag, temp directory or lease file. It decides each one as follows:

| Lease | Decision |
|---|---|
| Held by a running process | Kept |
| Cannot be checked (for example, the path is not a file or access is denied) | Kept, with a warning |
| Released (its run has ended or was killed) | Removed, whatever the resources' creation times |
| None: the project comes from a script that predates leases | Removed only when all of these are older than 45 minutes: the UTC stamp in its name, the creation time of its temp directories, and the creation time Docker reports for every container, volume, network and image. Any unreadable time keeps it, with a warning |

The fallback for projects without a lease covers the transition from older scripts:

- Their names carry local time, which on a host west of UTC looks hours older than it is.
- A fully cached build gives its images the creation time of an earlier build.

Those scripts create the project's temp directory before they build, so an active run always has a recent one.

Removal only touches:

- resources labelled `com.docker.compose.project=<project>`, for a name matching `mtval-<14 digits>-<6 hex>`;
- among those, volumes only when their names also start with `<project>_`;
- the two tags `<project>-service:validation` and `<project>-web:validation`. Removing a tag does not remove an image that other tags still use.

A project kept with a warning is never removed automatically; it stays until removed by hand. If no validation is running:

1. List its containers, volumes and networks with `docker ps -a`, `docker volume ls` and `docker network ls`, filtered by `label=com.docker.compose.project=<project>`, and remove them by ID.
2. Remove the two image tags.
3. Delete `%TEMP%\<project>`, `%TEMP%\<project>-guard` and `%TEMP%\mtval-leases\<project>.lease`.

`scripts/tests/validate.cleanup.tests.ps1` tests this against the local Docker daemon. It needs `nginx:latest` and `redis:7-alpine` already present, and pulls nothing. It limits cleanup to its own throwaway projects, uses its own throwaway owner markers (never `mtval-validation-owner`), and checks that every other Docker resource, temp directory and lease is unchanged. It also covers a second account's run stopping before cleanup, fail-closed marker checks, temp directories that contain or are junctions, and credential scrubbing:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/validate.cleanup.tests.ps1
```

### Validation account

Leases and temp directories are in the running account's `%TEMP%`, which other Windows accounts cannot see. If two accounts validated against the same Docker daemon, each would see the other's active projects as unleased leftovers, and the 45-minute fallback could remove a long run of the other account. Only one Windows account may therefore run Integration validation against a Docker daemon:

- The first Integration run creates the volume `mtval-validation-owner` with the label `mtval.validation-owner=<account SID>`. When two runs create it at once, Docker keeps the labels of the first.
- Every Integration run checks that label before it takes its lease. A run from another account, a marker without the label, or a Docker command that fails stops the stage with exit code 127, before it creates or removes anything.
- Cleanup of abandoned projects refuses to run unless that check passed in the same run.
- The marker matches no validation project name, so cleanup never removes it.

#### Changing the validation account

1. Make sure no `validate.ps1` runs from either account (`Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object CommandLine -match 'validate\.ps1'`).
2. As the current owner account, confirm that no validation project is running: `docker ps --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}} {{.Status}}'` lists no `mtval-*` project with status `Up`.
3. Record the current owner: `docker volume inspect --format '{{json .Labels}}' mtval-validation-owner`.
4. Remove the marker: `docker volume rm mtval-validation-owner`. Only this volume; leave every other volume in place.
5. Run one Integration stage as the new account. It claims the daemon and prints `Validation owner verified`.

Projects left by the previous account have no lease the new account can see. The new account removes them only under the conservative no-lease rule (name, temp directories and every Docker creation time older than 45 minutes). The previous account's `%TEMP%\mtval-*` directories and leases are never removed by the new account; delete them from the previous account if wanted.

### Line endings

The host's system Git configuration sets `core.autocrlf=true`. Without `.gitattributes`, a fresh worktree checks out CRLF files and Prettier rejects every file. `.gitattributes` forces LF checkouts.

## Continuous integration

`.github/workflows/validate.yml` runs the `Static` and `Unit` stages on a Windows runner for pull requests to `main`, pushes to `main` and manual runs. The Integration stage needs a local Docker daemon and runs only locally. A GitHub concurrency group holds one running and one pending run, and a newer pending run replaces the older pending one. Pull request runs share a group per branch, so a superseded run is cancelled. Push and manual runs get a group per commit, so every push to `main` runs to completion.

The `Detect application` job decides whether validation runs:

| Change has `package.json` and `package-lock.json` | Base commit has them | Result |
|---|---|---|
| Yes | Any | `Static and unit validation` runs |
| No | No | `Static and unit validation` is skipped, and the run summary says validation did not run |
| No | Yes | `Detect application` fails, because a change must not remove the application |

The base commit is the pull request base, or the previous `main` for a push. A manual run has no base, so it skips when the application is missing. GitHub treats a skipped required check as passing; the third row is what keeps the required checks meaningful now that `main` has the application.

## Branch protection on `main`

Verified on 3 December 2026 with `gh api repos/jlicata89/manga-tracker/rulesets`:

- `Main-1` (active, no bypass): blocks deleting `main` and force pushes.
- `Main-2` (active): for anyone without bypass, changes reach `main` only through a pull request with one approving review, and the checks `Detect application` and `Static and unit validation` must pass.
- `Copilot review for default branch` (active): requests a Copilot review on pull requests.

`Main-2` lets the repository admin role bypass it always (`bypass_mode: always`). The owner holds that role, so the owner can merge their own pull request without a second approver, and can also push to `main` directly. Anything using the owner's `gh` login has the same power, so the rule that agents never merge or push to `main` rests on AGENTS.md and agent permissions, not on the ruleset.
