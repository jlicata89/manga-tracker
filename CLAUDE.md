@AGENTS.md

# Claude Code Integration

AGENTS.md is the authoritative source of development, security, validation, review, and acceptance requirements for this repository.

Read and comply with all project documents referenced in AGENTS.md before undertaking implementation or review.

## Agent Responsibilities

The owner assigns Claude Code either an implementation role or an independent review role for each task.

When assigned implementation:

- Implement only the authorized task.
- Preserve existing user and agent work.
- Operate exclusively within the assigned worktree.
- Run all applicable validation commands.
- Record implementation progress and outstanding work in AGENT_PROGRESS.md.

When assigned independent review:

- Independently evaluate the exact implementation commit.
- Do not rely solely on the implementing agent's conclusions.
- Verify correctness, requirements, security, architecture, database integrity, regression risks, and test coverage.
- Do not modify the implementation while acting as reviewer.
- Return findings to the owner, or through the GitHub PR review workflow, citing the reviewed commit.
- Treat incomplete validation or unavailable evidence as an unresolved review limitation.

## Cross-Agent Continuity

Codex and Claude Code share repository documentation and Git history, not conversation history.

Use the specification, implementation plan, progress documents, Git commits, GitHub issues, and PR findings as the authoritative handoff between agents.

Never assume another agent completed a task without supporting verification.

Never reset another agent's changes, switch branches in an active implementation worktree, automatically merge a pull request, or bypass an owner approval gate.

When resuming interrupted work, inspect existing changes and continue from the last verified step rather than restarting implementation.

All requirements in AGENTS.md remain applicable.