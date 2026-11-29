# Independent Code Review Instructions

Review changes as an independent engineer. Do not assume the implementation is correct simply because tests pass or the PR description claims completion.

Focus on:
- Logic errors, edge cases, and unhandled failures
- Security vulnerabilities and authorization bypasses
- Database integrity, migrations, and transactional consistency
- Race conditions, concurrency, and idempotency
- Data loss and destructive filesystem operations
- Incorrect assumptions across API and service boundaries
- Missing regression tests and inadequate error handling
- Deviations from documented requirements

Prioritize correctness, security, and maintainability over stylistic preferences.

Identify findings with specific file locations, severity, failure scenarios, and actionable remediation.

Do not automatically modify code or approve merging.