# Software Factory integration

AGENTS.md is the authoritative instruction source for Codex and Claude Code. CLAUDE.md imports it. This document records verified facts about the installed Software Factory and how this repository uses it. It contains no additional agent rules.

Verified against Software Factory `b731b22` (`C:\software-factory\.worktrees\services`), Codex CLI 0.172.0 and Claude Code 2.1.332 on 27 November 2026. Re-verify after upgrading Software Factory.

## Repository configuration

`.factory/config.json` is read from `origin/main`, not from the task worktree (`RepositoryConfigurationReader`). Configuration changes take effect only after they merge. The supported keys are `baseBranch`, `buildCommands`, `testCommands`, `maxImplementationAttempts`, `maxReviewAttempts`, `maxReviewFixAttempts`, `requireHumanMerge`, `publish` (`manual` or `auto-draft`), `maxQuotaInterruptions`, `smokeTest` and `deployments`. Unknown keys are ignored without warning.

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

## Validation

Each build and test command runs as its own step with a 30-minute timeout, in the task worktree, with the factory's environment. Every command loads `scripts/factory-validate.ps1` from `origin/main` and runs one stage:

| Factory step | Stage | Work |
|---|---|---|
| Build | `Static` | `npm ci`, `npm run check` (tsc, ESLint, Prettier), `npm run build` |
| Test | `Unit` | `npm test` |
| Test | `Integration` | Isolated Compose stack, all `tests/*.integration.ts` suites in the API container, synthetic seed, Playwright, restart persistence check |

Loading the script from the base branch means an implementing agent cannot weaken the isolation and teardown logic in its own branch. Package scripts and tests are still read from the task branch, so review must cover changes to `package.json` and `tests/`.

The commands use the absolute path of Windows PowerShell, because the factory resolves a bare executable name in the task worktree before `PATH`. The script resolves tools with `Get-Command`, which never searches the current directory.

Local use:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/factory-validate.ps1 -Stage All
```

### Integration isolation

The script enforces isolation itself rather than trusting the checked-out compose file:

- Compose project `mtval-<timestamp>-<random>` with `--project-name`, which overrides `name: manga-tracker`. A bare `docker compose` command in any checkout targets the live `manga-tracker` project and its volumes.
- Image tags unique to the project. The live `manga-tracker-*:local` images are never rebuilt or retagged.
- A generated `--env-file` with random passwords. The checkout's `.env` is never read and inherited database, Redis and Compose variables are removed. Publisher collection and Comic Vine are disabled.
- Loopback web port chosen from 3200–3299. The host ports 3000, 3100, 5080, 5432 and 5433 are excluded.
- The rendered `docker compose config` is rejected before start-up if it has bind mounts, external or foreign volumes, host networking, privileged containers, devices, secrets, extra published ports, foreign build image tags, non-empty publisher or Comic Vine settings, or database and Redis URLs that point outside the project.
- `finally` re-checks the project name, runs `down --volumes --remove-orphans` for that project only, removes its two image tags and reports leftovers. Steps share a 25-minute budget so teardown completes within the factory timeout.

Exit code 127 marks an operational failure (Docker unavailable, missing tool, isolation not established). The factory does not spend a repair attempt on exit code 127.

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

Review limitations in the installed version:

1. **Review is opt-in.** It runs only when the issue has the `request-review` label, the phrase "request review" in its title or body, or the implementing agent reports risks. Otherwise the task goes straight from validation to ReadyForPublish.
2. **Review fails open.** If the configured review profile is unknown, no reviewer is available, or all review attempts fail, the step returns success and the task reaches ReadyForPublish without a review.
3. **No cross-provider enforcement.** The reviewer is chosen by the same fallback order as implementation, with no comparison to the implementing provider. `ReviewPreferredAgent` is `Claude` (deep class). A task Claude implements through fallback is reviewed by Claude. When Claude is unavailable, Codex can review its own work.
4. **Review cannot approve a merge.** Findings of severity `high`, or `medium` with `acceptance-criterion` or `user-workflow` impact, go back to the implementer for up to two fix rounds and then require a human. With `requireHumanMerge: true`, every PR is a draft that only the owner merges.

The owner must therefore confirm on the dashboard that a completed review by a different provider exists for the exact head commit before requesting publication or merging.

## Agent permissions

The global profiles in `src/Factory.Orchestrator/appsettings.json` decide agent permissions. A repository cannot override them.

- Claude always runs with `--dangerously-skip-permissions`, with prompt delivery as an argument.
- Codex runs `exec --approve-for-me`, using the workspace-write sandbox with automatic approval review. Its resume arguments include `--dangerously-bypass-approvals-and-sandbox` but are not used, because `SupportsSessionResume` is false.
- Grok uses `--permission-mode auto --sandbox workspace` and is a fallback candidate when installed.
- Agents run as the host Windows user. Worktree isolation is not filesystem, network or credential isolation: an agent can reach the owner's home directory, Git and GitHub credentials, Docker (including the `manga-tracker` project) and other repositories.

`.claude/settings.json` adds project deny rules for secret files, merges, force pushes, destructive Git operations and destructive Docker commands. It requires confirmation for pushes, PR and issue edits, and Compose lifecycle commands. Whether deny rules still apply under `--dangerously-skip-permissions` has not been verified. Bash prefix rules can also be bypassed through other tools and shell constructs, so treat them as defense in depth. No repository-level Codex permission file is added; its sandbox comes from the factory profile.

## Activation checklist

1. Merge PR #1 after independent review and owner acceptance (Phase 2 gate). Until then `main` contains no application and validation exits with code 127.
2. Merge this integration so the validation script and configuration exist on `origin/main`.
3. Create the `request-review` and `coding:deep` labels.
4. Decide the review routing: in the global `ReviewPreferredAgent`, choose a provider different from the implementer, and confirm Codex is available (its availability check was timing out on 27 November 2026).
5. For each approved issue, apply `coding:deep`, `request-review` and then `factory:ready`. Activate prerequisites before dependents.
6. Before publication, confirm that validation passed and a completed review by a different provider exists for the exact head commit.
