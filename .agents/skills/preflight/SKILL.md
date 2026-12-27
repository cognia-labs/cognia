---
name: preflight
description: Audit a scoped Cognia change before completion or commit. Select relevant reviewers, verify their findings and run the affected gates.
---

# Preflight

## 1. Scope the diff

Use the task's paths with `rtk git status --short -- <paths>` and
`rtk git diff HEAD -- <paths>`. Inspect new files separately. For a branch,
use `rtk git diff <base>...HEAD -- <paths>` with the actual base. Exclude other
sessions' hunks even within a shared file.

- For changed source comments, apply [no-comments](../no-comments/SKILL.md)
  to the hunks, including removals. Send disputed constraints to the independent
  reviewer once, with the actual diff. Ordinary narration needs no extra agent.
- For changed agent instructions, skills or contributor guidance, apply
  [no-prose](../no-prose/SKILL.md) to the changed claims only. Skip experiments
  during routine preflight.

For UI behavior changes, check the applicable evidence from
[UI verification](../../../docs/development/WORKFLOW.md#ui-verification).
Reuse verified results and name untested hosts. Keep `improve-react` and
`improve-ui` manual. Neither adds a preflight auditor or score gate.

If the change has an evidence ledger (`docs/evidence/*.md`, from the
`evidence-driven-dev` skill), include its path in every auditor's scope
statement: its Risks and Verification obligations are claims the auditors
should check as well as the generic rules.

## 2. Dispatch applicable auditors in parallel

Supply the base, owned paths and relevant hunks. Request findings with
locations and evidence. If delegation is unavailable or restricted, perform
the applicable checks locally and disclose the lack of independent review.

| Auditor (subagent_type)  | Run when the diff touches…                                  |
| ------------------------ | ----------------------------------------------------------- |
| `test-gap-auditor`       | anything under `components/ hooks/ lib/ stores/ src-tauri/` (see `AGENTS.md` / `CLAUDE.md` test rules) |
| `i18n-reviewer`          | any `.tsx` or anything under `i18n/messages/`               |
| `static-export-auditor`  | `app/`, `next.config.ts`, `package.json` deps, or new Node-ish imports in bundled code |
| `tauri-rust-reviewer`    | anything under `src-tauri/` or `crates/`                    |
| `pii-gate-auditor`       | `lib/claude/ lib/ai/ lib/connectors/ lib/twin/ lib/memory/ lib/vector/ sidecar/` or any new outbound call |
| `wiring-auditor`         | any NEW module/component/command/plugin/initializer/setting — verifies it is reachable at runtime |

When a trigger is uncertain, inspect its boundary before skipping it.

## 3. Synthesize

Merge the reports into one list ordered by severity:

1. **Blockers** — would fail a gate or break production (missing test on a
   gated path, PII bypass, dead `app/api/` route, unregistered command)
2. **Should-fix** — stale tests, missing zh-CN keys, hard-coded strings
3. **Needs decision** — anything an auditor flagged as judgment-call; put
   these to the user in Chinese, don't resolve silently

Deduplicate cross-auditor overlaps (e.g. a new file flagged by both test-gap
and i18n). Fix blockers before proceeding unless the user says otherwise.

If there is a ledger, finish synthesis by updating it: record auditor
findings as evidence on the matching obligations, then run
`node .agents/skills/evidence-driven-dev/scripts/ledger.mjs check <ledger> --final`
and fix what it reports. Blocked real-environment obligations go to Residual
risks; don't drop them.

## 4. Deterministic gates (after fixes, before commit)

Run the applicable [stage 8 gates](../../../docs/development/WORKFLOW.md#gates-stage-8).
Report commands, actual results, exact relevant failures and untested boundaries.
Reuse current results only if the checked inputs have not changed.
