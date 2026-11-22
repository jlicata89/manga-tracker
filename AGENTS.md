# Manga Tracker development
Read this file, MANGA_TRACKER_AGENT_SPEC.md, ARCHITECTURE.md, IMPLEMENTATION_PLAN.md and AGENT_PROGRESS.md before editing implementation. Inspect Git status and verify the handoff against the checkout. The specification is the product contract. This is a greenfield English edition catalog.

Keep API, web, worker, database and provider contracts separate. Use strict TypeScript, validate inputs at boundaries, version schema changes, and preserve earlier verified work. Retain source identity, provenance and uncertainty. Keep manual ownership independent from provider updates and file evidence.

Establish shared contracts, then delegate isolated publisher, frontend and test work to parallel subagents when possible. Assign each file a single writer. Require an independent implementation review and record findings, corrections and verification before marking a package complete.

Work in small packages. Run formatting, lint, type checks, unit, integration and relevant browser tests. Record actual commands, failures, migration impact, recovery and next task in AGENT_PROGRESS.md after each increment. Update the plan, architecture and user setup instructions when behavior changes. Commit authorized verified changes only, keep secrets and runtime data out of Git, and never reset user work.

Phase 1 must pass on Docker before Phase 2. Ship the real calendar before starting CBZ work. Use allowlisted publisher interfaces only after reviewing current access terms, robots and limits. Keep keys private, use restricted containers and authenticate administration. Never fetch book pages. File scanning defaults to read-only. Stage and validate writes, retain originals and require review for ambiguity or missing calibration. Seek approval for destructive migrations, production deployments and public exposure.

## Pull requests

Use GitHub CLI (`gh`) to create and manage this repository's pull requests.

1. Verify the active GitHub account with `gh auth status`.
2. Push the feature branch and confirm its remote commit matches local `HEAD`.
3. Read the repository's default branch with `gh repo view --json defaultBranchRef`. Check for an open PR with the same head and base. Update it with `gh pr edit` if one exists, otherwise use `gh pr create --base <default-branch> --head <feature-branch>`.
4. Include a summary of the changes, tests performed and their results, known limitations, and outstanding work in the PR description.
5. Verify the PR's head, base and URL with `gh pr view` and return the URL to the owner for review.

Merge a pull request only after the repository owner explicitly approves the merge.
