---
name: improve-react
description: >-
  Explicit, read-only React audit for Cognia (React 专项审计). Triage a scoped
  React Doctor report against real call paths and prepare selected repair
  plans. Exclude routine edits, direct fixes and automatic preflight scans.
---

# Audit React in Cognia

Run only on an explicit audit request. Leave source, project dependencies, hooks and
CI untouched. Never run the scanner's install, fix or publishing commands.
For a direct fix use the ordinary implementation workflow. Deliver findings
in chat unless the user requests a durable plan.

## Establish scope and collect evidence

Start at the requested application, interaction and owning files. Identify
entry point, render frequency, data size, active subscriptions and relevant
ESLint exceptions. Distinguish the app's static export from other workspaces.
For broad audits split by product path, deduplicate shared owners and account
for any excluded files. Record the revision and concurrent edits.

When asked to review a supplied report, analyze it as given. Flag any missing
coverage, revision or version mismatch. Do not rescan unless requested.
For a new scan, use pinned React Doctor **0.9.23**. Keep tooling outside the
workspace dependency graph. When local tool installation is authorized and
the pinned cache is absent, provision it once from the repository root.

```sh
rtk proxy npm install --prefix .cache/ui-skills/react-doctor-0.9.23 --ignore-scripts --no-audit --no-fund --no-save --package-lock=false react-doctor@0.9.23
```

Example for one hook. Replace the source path with the actual in-scope files.
Use a fresh directory, keep the report local and check the tool version first.

```sh
doctor=.cache/ui-skills/react-doctor-0.9.23/node_modules/.bin/react-doctor
rtk proxy env REACT_DOCTOR_NO_TELEMETRY=1 "$doctor" --version
run=$(rtk proxy mktemp -d .cache/ui-skills/audit.XXXXXX)
rtk proxy env CI=1 REACT_DOCTOR_NO_TELEMETRY=1 "$doctor" hooks/chat/use-sessions.ts \
  --no-score --no-supply-chain --no-cache --no-dead-code --no-parallel \
  --max-duration 90 --json --json-out "$run/report.json"
```

- The scoped lint example excludes workspace dead-code analysis. That check
  can traverse unrelated generated assets even with explicit file arguments.
  Include it separately only for requested workspace analysis. Record the
  scanner's actual scope even when only reviewing a subset of its findings.
- Inspect exit status, `ok`, `error`, `projects[].analyzedFiles`, `complete`,
  `skippedChecks` and `skippedCheckReasons` when present. Record version,
  elapsed time, exclusions and diagnostics. A zero exit can hide partial
  results. If unavailable or incomplete, name the gap and clearly separate
  manual findings. Never present a skipped check as clean.
- Keep scores, telemetry and dependency lookups disabled. Use local rule
  explanations. Never send source, raw diagnostics or user content to a rule
  service. Remove the transient report after extracting evidence unless the
  user needs it. Leave user-supplied reports intact.

## Review and prioritize

Read [AUDIT.md](AUDIT.md) for the relevant categories. Re-open each owner
and caller. Check the triggering inputs, intentional exceptions, adjacent
tests and counterexamples. Separate vendored primitives and generated assets.
Verify suspected rerenders and costs with runtime evidence using
`optimize-cognia-performance` before claiming an improvement.

Report actual coverage and counts, followed by a table of impact, location,
rule, trigger, evidence, smallest repair and verification. Rank by reach,
frequency and user cost relative to effort. Keep duplicates, inconclusive
hypotheses and rejected warnings out of the confirmed count. Zero confirmed
findings is valid.

For a requested plan use [PLAN-TEMPLATE.md](PLAN-TEMPLATE.md) and the user's
destination or `docs/plans/YYYY-MM-DD-<topic>.md`. Hand selected findings to
`audit-fix` only when implementation is authorized separately.
