# Manga Tracker Development

## Project Authority and Required Context

Read this file and the following documents before editing implementation:

- MANGA_TRACKER_AGENT_SPEC.md
- ARCHITECTURE.md
- IMPLEMENTATION_PLAN.md
- AGENT_PROGRESS.md
- .factory/config.json, when present

Inspect Git status, the active branch, current worktree, outstanding pull requests, and applicable review findings. Verify the documented handoff against the actual checkout.

The specification is the product contract. This is a greenfield English edition manga catalog.

Repository documentation, verified implementation state, and explicit owner decisions take precedence over assumptions derived from previous agent conversations.

Do not invent project decisions, declare incomplete work finished, or advance past mandatory acceptance gates.

## Development Governance

Keep API, web, worker, database, and provider contracts separate.

- Use strict TypeScript.
- Validate inputs at application boundaries.
- Version schema changes.
- Preserve earlier verified work.
- Retain source identity, provenance, and uncertainty.
- Keep manual ownership and follow tracking independent from publisher updates and file evidence.
- Preserve existing architectural and security requirements.

Establish shared contracts before delegating isolated publisher, frontend, and test work to parallel subagents when possible.

Assign each file a single writer. Use separate Git worktrees for independent implementation and review agents.

Require an independent implementation review and record findings, corrections, and verification before marking a package complete.

Work in small, explicitly scoped implementation packages.

Do not weaken requirements, remove meaningful tests, or change acceptance criteria simply to obtain passing validation.

## Git and Working Tree Safety

Before making changes:

1. Verify the active branch and working directory.
2. Inspect tracked and untracked changes.
3. Confirm that the current worktree is assigned to the requested task.
4. Determine whether another agent is actively modifying the same worktree.

Never reset, discard, overwrite, or relocate user work without explicit authorization.

Do not use destructive Git commands to resolve unexpected repository state.

Do not switch branches in a worktree containing another agent's active or incomplete implementation.

Create a separate Git worktree when undertaking unrelated development or review work.

Do not commit secrets, credentials, environment files, runtime data, database contents, temporary test artifacts, or unrelated changes.

Commit only authorized and verified changes.

## Implementation Phases and Acceptance Gates

Use IMPLEMENTATION_PLAN.md and AGENT_PROGRESS.md as the authoritative sources for implementation status and sequencing.

Phase 1 must pass on Docker before Phase 2.

Ship and verify the real English release calendar before starting CBZ file scanning work.

Phase 2 must satisfy its implementation, validation, independent review, and owner acceptance requirements before Phase 3 begins.

An open pull request, successful build, or agent-reported completion does not independently establish owner acceptance.

Do not begin a later implementation phase while a required preceding acceptance gate remains unresolved.

Do not duplicate previously completed or active implementation work.

## Software Factory Integration

This repository supports autonomous development using Software Factory.

The repository-specific orchestration configuration is located at:

.factory/config.json

Inspect the actual configuration and installed Software Factory implementation before relying on any orchestration behavior.

The required project policies are:

- Base branch: main, unless explicitly changed by the owner.
- requireHumanMerge: true.
- Initial publication policy: manual.
- Maximum implementation attempts: 5.
- Maximum review execution attempts: 3.
- Maximum structured review correction attempts: 2, where supported.
- Bounded quota interruption recovery, where supported.
- Independent implementation and review executions.
- Human approval before merging.
- No automatic production deployment.

The actual supported configuration schema must be verified against the installed Software Factory version.

Do not assume unsupported settings are enforced merely because they appear in a configuration file.

The owner may explicitly authorize automatic draft PR publication after successful integration testing. Automatic draft publication does not authorize automatic merging.

Factory-driven work must use isolated task branches and worktrees.

Only tasks explicitly authorized by the owner may be implemented.

Do not assign factory:ready or otherwise activate additional implementation tasks without authorization.

Respect GitHub issue dependencies, implementation sequencing, and existing acceptance requirements.

### Independent Review Requirements

An implementation is not accepted until an independent review has successfully completed.

The reviewer must inspect the actual implementation, applicable requirements, validation results, and exact reviewed commit.

Implementation agents must address valid blocking and important findings before acceptance.

A failed, interrupted, skipped, or unavailable review does not constitute approval.

If Software Factory permits publication after review attempts are exhausted, the task must still be treated as requiring human intervention and must not be considered accepted.

Changes to the reviewed commit require appropriate re-review.

Do not bypass existing GitHub branch protection, required CI checks, independent review requirements, or owner approval gates.

### Interrupted Execution and Quota Recovery

When resuming interrupted work:

1. Inspect the assigned branch, worktree, and current repository state.
2. Identify the last completed implementation step.
3. Inspect existing uncommitted changes and preserve valid work.
4. Check outstanding PR comments, review findings, and CI results.
5. Resume incomplete authorized work without duplicating completed changes.
6. Update progress documentation after completing the next verified increment.

Quota exhaustion is a temporary execution interruption, not an implementation failure or permission to skip validation.

Do not restart an implementation from scratch solely because an agent session or usage allowance was interrupted.

## Testing and Validation

Run the applicable formatting, linting, type checking, unit, integration, and browser tests for each implementation package.

Inspect package.json, repository scripts, Docker Compose configuration, and project documentation to determine the current supported validation commands.

The expected baseline validation includes, where supported:

- npm ci
- npm run check
- npm run build
- npm test
- Database integration tests
- Calendar API integration tests
- Job and worker integration tests
- Worker health integration tests
- Relevant Playwright browser acceptance tests
- Docker deployment verification where required by the implementation phase

Test counts must be derived from actual execution results rather than hardcoded assumptions.

Record the exact commands executed, actual results, failures, and any tests that could not be performed.

Do not claim validation passed when it was skipped, interrupted, or executed against an unsuitable environment.

### Docker and Database Test Isolation

Integration and browser tests must use isolated test infrastructure.

Before starting Docker-based validation, verify:

- The Compose project name is unique to the test execution.
- Database and Redis instances are isolated from existing application services.
- Host ports do not conflict with existing services.
- Database credentials and connection strings target test resources.
- Volumes and bind mounts do not reference production data.
- The live manga library is not writable or otherwise exposed unnecessarily.
- Application seeding and migrations target only the isolated test environment.

Do not run docker compose down --volumes against an existing development or production Compose project.

Volume deletion is permitted only for explicitly identified, disposable test resources created for the current execution.

Never execute destructive migrations against a live database without owner approval.

If isolation cannot be established, report the affected validation as blocked rather than risking existing data.

Git worktree isolation alone does not provide filesystem, database, network, or process security isolation.

## Progress Documentation

After each verified implementation increment, update AGENT_PROGRESS.md with:

- Implementation package and current status.
- Files and contracts changed.
- Validation commands and actual results.
- Independent review findings and resolutions.
- Outstanding defects and limitations.
- Database migration impact.
- Recovery or rollback considerations.
- Next authorized implementation step.
- Required owner decisions or acceptance gates.

Update IMPLEMENTATION_PLAN.md, ARCHITECTURE.md, and user setup instructions when behavior or architecture changes.

Progress documentation must accurately reflect the repository and must not mark unmerged or unaccepted work as owner-approved.

## Publisher and Metadata Safety

Use allowlisted publisher interfaces only after reviewing current access terms, robots directives, and applicable limits.

Keep authentication keys and credentials private.

Retain publisher source identity, provenance, and uncertainty.

Do not silently discard conflicting metadata evidence.

Preserve manual ownership, follow tracking, and other user-controlled state during publisher synchronization.

Never fetch book pages or copyrighted book contents as part of publisher metadata collection.

Use restricted containers and authenticated administrative interfaces.

## CBZ and Library Safety

File scanning defaults to read-only.

Automatic matching must meet the confidence requirements defined in the product specification, including the established 95% confidence requirement.

Do not weaken matching thresholds or bypass required manual review.

Stage and validate proposed file and metadata writes.

Retain originals and require human review for ambiguous matches, insufficient confidence, or missing calibration.

Do not modify the live manga library during automated testing.

Seek explicit owner approval for destructive migrations, destructive file operations, production deployments, and public exposure.

## Pull Requests

Use GitHub CLI (gh) to create and manage this repository's pull requests when operating outside Software Factory's managed publication workflow.

1. Verify the active GitHub account with gh auth status.
2. Push the authorized feature branch and confirm its remote commit matches local HEAD.
3. Read the repository's default branch using gh repo view --json defaultBranchRef.
4. Check for an existing open PR with the same head and base.
5. Update the existing PR with gh pr edit when appropriate; otherwise use gh pr create --base <default-branch> --head <feature-branch>.
6. Include a summary of changes, tests performed and their results, independent review findings, known limitations, and outstanding work.
7. Verify the PR head, base, commit, and URL with gh pr view.
8. Return the PR URL to the owner for review.

When operating within Software Factory, respect its configured publication policy. Do not independently create a duplicate PR or bypass a manual publication gate.

Address outstanding review findings and verify corrections against the updated commit.

Do not dismiss independent reviewer findings without evidence and documented justification.

Merge a pull request only after the repository owner explicitly approves the merge.

No agent or orchestration service may infer merge approval from successful tests, AI review approval, task completion, or the absence of outstanding comments.

## Mandatory Stop Conditions

Stop and report the blocker when:

- Required owner approval is missing.
- Implementation scope or acceptance requirements are materially ambiguous.
- A required preceding phase has not been accepted.
- Required review or validation cannot be completed.
- Test infrastructure cannot be safely isolated.
- Unexpected user changes or conflicting agent activity are detected.
- Required credentials or dependencies are unavailable.
- A destructive operation requires authorization.
- Implementation or review retry limits have been exhausted.

Preserve the repository in a recoverable state and document the exact outstanding work.

Continue autonomously only while actionable, authorized work remains.