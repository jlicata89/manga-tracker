# Software Factory integration

AGENTS.md is the authoritative instruction source for Codex and Claude Code. CLAUDE.md imports it. This document records verified facts about the installed Software Factory and how this repository uses it. It contains no additional agent rules.

Verified against Software Factory `b731b22` (`C:\software-factory\.worktrees\services`), Codex CLI 0.172.0 and Claude Code 2.1.332 on 27 November 2026. Re-verify after upgrading Software Factory.

## Repository configuration

`.factory/config.json` is read from `origin/main`, not from the task worktree (`RepositoryConfigurationReader`). Configuration changes take effect only after they merge. The supported keys are `baseBranch`, `buildCommands`, `testCommands`, `maxImplementationAttempts`, `maxReviewAttempts`, `maxReviewFixAttempts`, `requireHumanMerge`, `publish` (`manual` or `auto-draft`), `maxQuotaInterruptions`, `smokeTest` and `deployments`. Unknown keys are ignored without warning.

`requireIndependentReview` is not a key of the installed `b731b22`, which ignores it. It is added by the owner's local Software Factory patch (see [Local Software Factory patch](#local-software-factory-patch)) and has an effect only when the factory runs that patch.

| Setting | Value | Enforcement |
|---|---|---|
| `baseBranch` | `main` | Task branches are created from `origin/<repository default branch>` (`factory/<issue>-<slug>`). |
| `requireHumanMerge` | `true` | Publication opens a draft PR. GitHub sync merges only when this is false. |
| `publish` | `manual` | A task waits in ReadyForPublish until a human requests publication. |
| `maxImplementationAttempts` | 5 | Bounds implementation and automatic validation-repair attempts. |
| `maxReviewAttempts` | 3 | Retries a failed review invocation. |
| `maxReviewFixAttempts` | 2 | Bounds fix rounds returned to the original implementing agent. |
| `maxQuotaInterruptions` | 20 | After 20 quota interruptions without a successful attempt, the task moves to NeedsHuman. |
| `deployments`, `smokeTest` | not set | No deployment provisioning and no factory smoke test. |
| `requireIndependentReview` | `true` | Local patch only. Every task is reviewed by a provider other than the implementer's, and a review that cannot run or fails moves the task to NeedsHuman. Ignored by the installed `b731b22`. |

## Validation

Each build and test command runs as its own step with a 30-minute timeout, in the task worktree, with the factory's environment. Every command downloads `scripts/factory-validate.ps1` from `main` on GitHub (`gh api .../contents/scripts/factory-validate.ps1?ref=main`, by the absolute path of `gh.exe`) and runs one stage. If the download fails, the command exits 127.

The download makes validation depend on GitHub's API, network access from the factory host, and an authenticated `gh`. The factory must be able to run `gh` as an authenticated user with access to this repository: the factory passes its own environment to validation commands (`ValidateStep`), and its services run as the owner's Windows user, so they use the owner's `gh` keyring login (verified on 28 November 2026 with `gh auth status`; `scripts/start.ps1` sets no `GH_*` or `GITHUB_TOKEN` variables). An expired login, a changed account, a GitHub outage or rate limiting makes every Static, Unit and Integration step exit 127. The factory treats exit code 127 as operational, so it does not spend implementation attempts on it, but no task can pass validation until `gh` works again. Check `gh auth status` first when every validation step reports `could not be read from main on GitHub`. The repository is public, so the download would also work without authentication, but only within GitHub's limit of 60 unauthenticated API requests an hour; the commands keep using `gh` so that a factory running many tasks does not hit it.

Validation has these other operational dependencies:

- Docker Desktop with Compose v2, for the Integration stage
- Node.js at `C:\Program Files\nodejs`
- the npm registry, for `npm ci`
- Docker Hub, for base images not already cached
- Microsoft Edge (or `BROWSER_CHANNEL`), for Playwright

A missing tool or an unreachable Docker daemon exits 127. An npm registry or Docker Hub outage during `npm ci` or the image build is reported as a validation failure (exit 1), because the script cannot tell it from a broken lockfile or Dockerfile.

The repository name `jlicata89/manga-tracker` is written into each of the three commands on purpose: a name taken from the local Git remote could be changed by an agent. Renaming or transferring the repository requires updating all three commands, and a fork keeps loading the script from this repository until it changes them.

The stages:

| Factory step | Stage | Work |
|---|---|---|
| Build | `Static` | `npm ci`, `npm run check` (tsc, ESLint, Prettier), `npm run build` |
| Test | `Unit` | `npm test` |
| Test | `Integration` | Guard self-test, removal of abandoned validation projects, isolated Compose stack, all `tests/*.integration.ts` suites in the API container, synthetic seed, Playwright, restart persistence check |

Each command downloads the script separately, so the three stages of one validation pass use whatever `main` holds when each starts. A merge to `main` during a pass can therefore run Static under one version of the validation policy and Integration under the next. Pinning the stages to one commit is not done in `.factory/config.json`: the only commit a command could pin to without help is one derived from the task worktree (its merge base with `origin/main`), and an agent can move those refs, which would let a task choose an older validation policy. A safe pin needs Software Factory to resolve the base commit itself and pass it to every command of the pass. That is a non-blocking follow-up; in practice only an owner merge to `main` changes the script, so the window is a merge during a running pass.

Validation commands, and the task code they run, do not receive `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY` or any `Factory__*` variable (`Factory__ConnectionString` holds the factory database password). The `gh` keyring login is not an environment variable, so task code running as the same Windows user can still use it; only a separate account closes that.

Loading the script from the base branch keeps the isolation guard and teardown out of the task branch's control. It does not contain the task's code:

- `npm ci` install scripts, `npm run check`, `npm run build`, `npm test`, Playwright and `tests/restart.integration.mjs` all run from the task branch, on the host, as the owner's user.
- They receive `COMPOSE_PROJECT_NAME` set to the disposable project and a `DOCKER_HOST` that points at a pipe that does not exist, so a bare `docker` or `docker compose` fails instead of reaching the live `manga-tracker` project. This is defense in depth only. A process that names the real endpoint (for example `docker -H npipe:////./pipe/docker_engine`) still reaches the daemon, and nothing stops it reading files or using credentials the owner's account can reach.
- The script is read from GitHub, not from the local `refs/remotes/origin/main`, which every worktree shares and an agent could move with `git update-ref` before validation. GitHub's `main` is still only as trustworthy as push access to it: without branch protection, anything holding the owner's `gh` credentials can push to `main` directly.

Review must therefore cover changes to `package.json`, `tests/` and any file that runs during validation.

The commands use the absolute paths of Windows PowerShell and `gh.exe`, because the installed factory resolves a bare executable name in the task worktree before `PATH`. The script resolves tools with `Get-Command`, which never searches the current directory.

Local use:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/factory-validate.ps1 -Stage All
```

`-Stage GuardSelfTest` runs only the isolation guard self-test, which needs Docker Compose but starts no containers.

### Integration isolation

The script enforces isolation itself rather than trusting the checked-out compose file:

- Compose project `mtval-<timestamp>-<random>` with `--project-name`, which overrides `name: manga-tracker`. A bare `docker compose` command in any checkout targets the live `manga-tracker` project and its volumes.
- Image tags unique to the project. The live `manga-tracker-*:local` images are never rebuilt or retagged.
- A generated `--env-file` with random passwords. The checkout's `.env` is never read and inherited database, Redis and Compose variables are removed. Publisher collection and Comic Vine are disabled.
- Loopback web port chosen from 3200–3299. The host ports 3000, 3100, 5080, 5432 and 5433 are excluded.
- The task's `docker-compose.yml` is rendered once with `docker compose config --no-env-resolution`. Restart policies are set to `"no"`, so a stack left by a killed run does not return after a reboot.
- The rendered configuration is checked against an allowlist, and any key the guard does not know is rejected:
  - Only the project's own `default` network and named volumes called `<project>_<volume>`, with no `external`, driver or IPAM options, and no aliases.
  - No bind, pipe or undeclared mounts, `env_file`, secrets or configs.
  - No `network_mode`, `extra_hosts`, `dns`, `links`, `external_links`, `privileged`, `cap_add`, `security_opt`, `devices`, `pid`, `ipc`, `uts`, `cgroup`, `container_name` or `labels`.
  - Build contexts inside the checkout, Dockerfiles inside the context, the project's own image tags, and no build `network`, `ssh`, `secrets` or `additional_contexts`.
  - One published port: web on `127.0.0.1:<port>->3000/tcp`.
  - `DATABASE_URL` and `REDIS_URL` must point at the project's `postgres` and `redis`. No environment value may name the Docker host (`host.docker.internal`, `host-gateway`, the Docker pipe or socket). Publisher sources and the Comic Vine key must be empty.
- Every later Compose command (start, exec, restart check) receives the checked configuration on standard input with `--file -`. No file holds it, and the task's compose file is never read again, so test code cannot change what those commands act on.
- Before any of this, a guard self-test renders a fixed fixture through the real `docker compose config` in 40 cases (one safe baseline and 39 unsafe overrides), and asserts exit code 127 and the expected reason for each rejection. If any case is wrong, the stage stops as operational.
- Teardown reads no compose file. It removes the containers, networks and volumes labelled with the project (a volume only if its name also starts with `<project>_`), then the two image tags, and reports leftovers. A volume of any other project is never removed, even if the task's compose file names it.
- Steps share a 22-minute budget and teardown has 5 minutes of its own, inside the factory's 30-minute kill. When the factory kills a run anyway, its `finally` block does not run; the next Integration run removes what it left. See [Stale cleanup](#stale-cleanup).
- The restart check's marker `.local/restart-check.json` is removed before `mark` and during teardown, so an interrupted run cannot fail every later run in the same worktree.
- If the stack fails to start while another process holds the chosen port, the stage exits 127 instead of reporting a code failure.

Containers can still reach services published on the host, such as the PostgreSQL that listens on `0.0.0.0:5432`, from application code that hardcodes an address. The guard checks configuration, not application code.

Untagged images and build cache from validation builds are not pruned. Docker offers no prune limited to one project, and a global prune would remove other projects' data.

Exit code 127 marks an operational failure (Docker unavailable, missing tool, isolation not established, guard self-test failed). The factory does not spend a repair attempt on it. The factory's `ValidationFailureClassifier` also treats any failure whose output contains `401`, `403`, `permission denied` or `no such file or directory` as operational, whatever the exit code. This repository's tests assert 401 and 403 responses, so a failing authorization test can be misclassified and skip automatic repair.

### Stale cleanup

Each Integration run takes a lease before it creates anything. It opens `%TEMP%\mtval-leases\<project>.lease` with no sharing, and keeps it open until its teardown has finished. Windows closes the handle when the process exits for any reason, including the factory killing the process tree. So the lease shows whether the run that owns a project is still running. The lease file is deleted once nothing of the project remains, and kept while leftovers exist.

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

### Validation account

Leases and temp directories are in the running account's `%TEMP%`, which other Windows accounts cannot see. If two accounts validated against the same Docker daemon, each would see the other's active projects as unleased leftovers, and the 45-minute fallback could remove a long run of the other account. Only one Windows account may therefore run Integration validation against a Docker daemon:

- The first Integration run creates the volume `mtval-validation-owner` with the label `mtval.validation-owner=<account SID>`. When two runs create it at once, Docker keeps the labels of the first.
- Every Integration run checks that label before it takes its lease. A run from another account, a marker without the label, or a Docker command that fails stops the stage with exit code 127, before it creates or removes anything.
- Cleanup of abandoned projects refuses to run unless that check passed in the same run.
- The marker matches no validation project name, so cleanup never removes it.

#### Changing the validation account

Do this when Software Factory moves to its own Windows account, or when validation moves back:

1. Stop Software Factory (`scripts\stop.ps1`), and make sure no `factory-validate.ps1` runs from either account (`Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object CommandLine -match 'factory-validate'`).
2. As the current owner account, confirm that no validation project is running: `docker ps --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}} {{.Status}}'` lists no `mtval-*` project with status `Up`.
3. Record the current owner: `docker volume inspect --format '{{json .Labels}}' mtval-validation-owner`.
4. Remove the marker: `docker volume rm mtval-validation-owner`. Only this volume; leave every other volume in place.
5. Run one Integration stage as the new account. It claims the daemon and prints `Validation owner verified`.

Projects left by the previous account have no lease the new account can see. The new account removes them only under the conservative no-lease rule (name, temp directories and every Docker creation time older than 45 minutes). The previous account's `%TEMP%\mtval-*` directories and leases are never removed by the new account; delete them from the previous account if wanted.

A project kept with a warning is never removed automatically; it stays until removed by hand. If no validation is running:

1. List its containers, volumes and networks with `docker ps -a`, `docker volume ls` and `docker network ls`, filtered by `label=com.docker.compose.project=<project>`, and remove them by ID.
2. Remove the two image tags.
3. Delete `%TEMP%\<project>`, `%TEMP%\<project>-guard` and `%TEMP%\mtval-leases\<project>.lease`.

`scripts/tests/factory-validate.cleanup.tests.ps1` tests this against the local Docker daemon. It needs `nginx:latest` and `redis:7-alpine` already present, and pulls nothing. It limits cleanup to its own throwaway projects, uses its own throwaway owner markers (never `mtval-validation-owner`), and checks that every other Docker resource, temp directory and lease is unchanged. It also covers a second account's run stopping before cleanup, fail-closed marker checks, temp directories that contain or are junctions, and credential scrubbing:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/factory-validate.cleanup.tests.ps1
```

### Line endings

The host's system Git configuration sets `core.autocrlf=true`. Without `.gitattributes`, a fresh worktree checks out CRLF files and Prettier rejects every file. `.gitattributes` forces LF checkouts.

## Agent routing

Routing is fixed when a task is created from an issue labeled `factory:ready` (`AgentIssueRouter`, `CodexIssueRouter`).

| Labels | Preferred agent | Class |
|---|---|---|
| none, or `coding:quick` (legacy `codex:luna`) | Codex | quick (`gpt-6-luna`) |
| `coding:deep` (legacy `codex:sol`) | Codex | deep (`gpt-6-sol`) |
| `factory:agent=pi` / `factory:agent=grok` | Pi / Grok | from class label |

- No label routes a task to Claude. Claude implements only through automatic fallback, or when an operator selects it.
- When the preferred agent is paused, at quota, unauthenticated or unavailable, the first fallback-enabled profile in configuration order is used: Codex, Claude, then Grok. Pi has fallback disabled.
- A review fix always returns to the original implementing agent. If that agent is unavailable, the task waits for quota.
- Issue dependencies use a line containing only `Depends on #N` or `Blocked by #N`. They are enforced only between issues that both have factory tasks. A pull request cannot be a dependency, so phase gates rest on the owner withholding `factory:ready`.

## Independent review

Review limitations in the installed version (the local patch removes the first three when `requireIndependentReview` is true):

1. **Review is opt-in.** It runs only when the issue has the `request-review` label, the phrase "request review" in its title or body, or the implementing agent reports risks. Otherwise the task goes straight from validation to ReadyForPublish.
2. **Review fails open.** If the configured review profile is unknown, no reviewer is available, or all review attempts fail, the step returns success and the task reaches ReadyForPublish without a review.
3. **No cross-provider enforcement.** The reviewer is chosen by the same fallback order as implementation, with no comparison to the implementing provider. `ReviewPreferredAgent` is `Claude` (deep class). A task Claude implements through fallback is reviewed by Claude. When Claude is unavailable, Codex can review its own work.
4. **Review cannot approve a merge.** Findings of severity `high`, or `medium` with `acceptance-criterion` or `user-workflow` impact, go back to the implementer for up to two fix rounds and then require a human. With `requireHumanMerge: true`, every PR is a draft that only the owner merges.

How review evidence relates to the published commit, verified from source at `b731b22` and the patch:

- Within one run, each review fix is validated again, and the validated head is reset before the next review, so the last review of a run always follows its last validation.
- Publication refuses to push a worktree whose `HEAD` differs from the validated head, or that has uncommitted changes. A reviewer that changes the branch therefore blocks publication instead of slipping changes in.
- A review result is stored without the commit it reviewed. Neither the dashboard nor publication can show or check that a review covers the exact head commit.
- After publication, anything with push access can update the pull request branch. Software Factory's merge guard compares the pull request head with the validated head only for merges it performs itself. With `requireHumanMerge: true` the owner merges on GitHub, and that guard does not apply.

The owner must therefore confirm on the dashboard that a completed review by a different provider exists for the exact head commit before requesting publication or merging. A ruleset that dismisses stale approvals and requires approval of the most recent push ties the owner's GitHub approval to the head commit.

## Agent permissions

The global profiles in `src/Factory.Orchestrator/appsettings.json` decide agent permissions. A repository cannot override them.

- Claude always runs with `--dangerously-skip-permissions`, with prompt delivery as an argument.
- Codex runs `exec --approve-for-me`, using the workspace-write sandbox with automatic approval review. Its resume arguments include `--dangerously-bypass-approvals-and-sandbox` but are not used, because `SupportsSessionResume` is false.
- Grok uses `--permission-mode auto --sandbox workspace` and is a fallback candidate when installed.
- Agents run as the host Windows user. Worktree isolation is not filesystem, network or credential isolation: an agent can reach the owner's home directory, Git and GitHub credentials, Docker (including the `manga-tracker` project) and other repositories.

`.claude/settings.json` adds project deny rules for secret files, merges, force pushes, destructive Git operations and destructive Docker commands, and asks before pushes, PR and issue edits, and Compose lifecycle commands. Treat it as advisory:

- The command rules are `Bash(...)` prefix rules. They do not cover the PowerShell tool, and simple variants get past them (`docker compose -p manga-tracker down -v`, `docker volume remove`, `gh api .../merge`, `cat .env`).
- Under `--dangerously-skip-permissions`, `ask` rules never prompt, and whether `deny` rules still apply has not been verified.

No repository-level Codex permission file is added; its sandbox comes from the factory profile.

### Software Factory limitations that block activation

These are properties of the installed Software Factory and the GitHub plan. Changing them is an owner and Software Factory decision, outside this repository:

- `ProcessRunner` resolves a bare command name in the working directory before `PATH`. `RepositoryConfigurationReader`, among 18 call sites, runs bare `git`, and on the verification-resume path its working directory is the task worktree (`TaskExecutor.cs`). A `git.cmd` committed in a task branch could therefore forge `.factory/config.json`, including `requireHumanMerge`. This was verified from source, and the local patch's regression test reproduces it against `b731b22`.
- The factory's own `git` commands (for example the merge during base-branch synchronization) run hooks from the repository cache's shared hooks directory, which agents can write to.
- Agents run with the owner's `gh` credentials, so only Software Factory's own `requireHumanMerge` check stands between an agent and a merge.
- The repository became public on 28 November 2026, which makes rulesets available on the Free plan. None protects `main` yet: a `main` ruleset exists but is disabled. A ruleset alone does not separate the factory from the owner while both use the same GitHub account.

### Local Software Factory patch

Branch `local/security-hardening` in the worktree `C:\software-factory-hardening` addresses the first two limitations and the review gaps. It has two commits on `b731b22`, `eb961cf` and `85bf068`, and is local only and not deployed:

- Bare command names are resolved only against fully qualified `PATH` directories, never the working directory.
- `.factory/config.json` is read in the bare repository cache, and on the verification-resume path the cache is fetched again first.
- Every factory `git` process runs with hooks and `core.fsmonitor` disabled. Git LFS `pre-push` uploads would therefore not run for factory pushes; this repository does not use LFS.
- `requireIndependentReview`: mandatory review, never by the implementing provider, and fail closed.
- `scripts/start.ps1` refuses to start the services when the commit the services worktree was reset to lacks `scripts/local-patch.json`, which only the patched branch carries (`85bf068`).

`scripts/start.ps1` hard-resets `.worktrees/services` to `origin/main` on every start. Running the patch therefore means pointing `origin` of `C:\software-factory` at a controlled remote whose `main` is the patched branch. The guard then stops a start if `origin` is pointed back at the upstream, or if that `main` is reset to an upstream commit. What stays open even with the patch: agents still run as the owner's Windows user, so they can modify the factory itself, its database, the repository cache configuration (for example a credential helper) and the owner's `gh` login. Only a separate account or sandbox for agents closes that.

### Continuous integration

`.github/workflows/validate.yml` runs the `Static` and `Unit` stages on a Windows runner for pull requests to `main`, pushes to `main` and manual runs. It is not yet a required check. A GitHub concurrency group holds one running and one pending run, and a newer pending run replaces the older pending one whatever `cancel-in-progress` says. Pull request runs share a group per branch, so a superseded run is cancelled. Push and manual runs get a group per commit, so every push to `main` runs to completion. Actions minutes are free for public repositories.

The `Detect application` job decides whether validation runs:

| Change has `package.json` and `package-lock.json` | Base commit has them | Result |
|---|---|---|
| Yes | Any | `Static and unit validation` runs |
| No | No (`main` before PR #1 merges) | `Static and unit validation` is skipped, and the run summary says validation did not run |
| No | Yes | `Detect application` fails, because a change must not remove the application |

The base commit is the pull request base, or the previous `main` for a push. A manual run has no base, so it skips when the application is missing.

GitHub treats a skipped required check as passing. The third row is what makes requiring the checks safe once PR #1 has merged: from then on, no change can skip validation by removing the application.

The transition:

1. Merge PR #1 after review and owner acceptance. The run for its merge commit on `main` must show `Static and unit validation` as passed, not skipped.
2. Open any later pull request, and confirm that both checks run and pass.
3. In a ruleset for `main`, add both `Detect application` and `Static and unit validation` as required status checks (see the activation checklist).
4. Leave the skip path in place. Once `main` has the application, no pull request or push to `main` can reach it.

## Activation checklist

Each step is an owner action or decision. Nothing here is done by an agent, and no label is applied until the step that names it.

1. **PR #10** (this validation change): independent review and owner merge.
2. **PR #1** (Phase 2): independent review by a different provider, owner acceptance and merge. Then verify the real English release calendar on Docker. Until PR #1 merges, `main` has no application and every factory validation exits 127. Decide whether issue #9 (live source verification) must also finish before Phase 3 starts.
3. **Software Factory patch**: deploy `local/security-hardening` from a controlled remote, so `scripts/start.ps1` cannot reset to the unpatched upstream (see [Local Software Factory patch](#local-software-factory-patch)). Then confirm that the review step runs and records a reviewer of a different provider on a pilot task.
4. **Credentials**: give the factory its own identity. Use a separate Windows account for the factory services, whose `gh` login is a GitHub machine user with Write (not Admin) access to this repository. While agents run as the owner's Windows user, they can read the owner's `gh` keyring token, and no ruleset can tell them apart from the owner. Move Integration validation to the new account with [Changing the validation account](#changing-the-validation-account); until then, the new account's Integration runs stop with exit code 127.
5. **Ruleset for `main`**, once step 4 is done. Replace the disabled `main` ruleset with one that has:
   - deletion and force-push protection;
   - pull requests required, with 1 approval;
   - stale approvals dismissed on push;
   - approval of the most recent push required;
   - after PR #1 merges, the required status checks `Detect application` and `Static and unit validation`;
   - no code-owner rule, because the repository has no `CODEOWNERS`;
   - the repository admin role as the only bypass actor, with bypass mode `pull_request`.

   With one human account, an approval requirement without that bypass would block every pull request the owner opens, because an author cannot approve their own pull request. The machine user has no bypass, so it can neither push to `main` nor merge without the owner's approval.
6. **Second provider**: confirm a second provider is available for review. With the patch and `requireIndependentReview`, a task whose only available reviewer shares the implementer's provider stops for a human. Codex's availability check was timing out on 27 November 2026.
7. **Labels**: create `factory:ready`, `request-review` and `coding:deep`. None exists yet.
8. **Pilot**: apply `coding:deep`, `request-review` and then `factory:ready` to issue #4 only. Before publication, confirm that validation passed and that a completed review by a different provider exists for the exact head commit. The factory does not record which commit a review saw (see [Independent review](#independent-review)).
9. **Remaining Phase 3 issues**, one at a time and only after the previous one is merged and accepted: #5 (depends on #4), #6 (depends on #5), #7 (depends on #4, #5 and #6), then #8 (depends on #5, #6 and #7).

Issue #9 is never labelled `factory:ready`. It needs owner-held access and runs interactively, separately from the factory.
