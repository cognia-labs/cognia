---
name: no-comments
description: Review changed source comments for redundant narration, lost constraints and stale advice. Use for comment cleanup or a diff that changes an invariant or suppression.
---

# Review comments in context

Use the caller's files and hunks. For implementation work, include this task's new
files and staged edits. If ownership is unclear, report findings only. Skip generated,
vendored and mirrored sources. A review alone never authorizes edits.

For a requested independent audit or a disputed constraint, give `comment-reviewer`
the scope and baseline when available and delegation is permitted. Otherwise apply
the same checks locally. Reviewers stop after the findings.

## Review

- Read the enclosing symbol and its consumers. Check removed comments too. Search
  for literal markers in scripts, tests and agent instructions before deleting them.
  For example, the wiring auditor reads the exclusions in `lib/headless/runtimes/index.ts`.
- Cut narration, obsolete milestones, commented-out code and lists derived from
  imports. Keep the reason for surprising behavior, including ordering, failure
  modes, safety assumptions, platform quirks and compatibility constraints.
- Protect licenses, public API contracts, examples used as tests, generated-region
  boundaries and tool directives. Trace suppressions to the actual diagnostic.
  Flag a hidden bug separately. Never drop a suppression just to shorten a diff.
- If a warning could become a type, assertion, test or lint, name the missing
  enforcement and a failing example. Keep the warning until the replacement
  covers that case. Preserve uncertain constraints and say what would settle them.

Report actionable findings with file, line, proposed action and evidence.
During an authorized edit, change only owned hunks. Verify the relevant checks
and inspect the diff for behavior changes. Leave unrelated refactors out.
