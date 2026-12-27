---
name: no-prose
description: Audit or trim agent instructions, skills and contributor guides. Use for context bloat, duplicated rules or stale workflow advice. Product docs use subsystem-docs.
---

# Audit agent guidance

Start with the requested paths or the current task's instruction diff. Report
only for an audit. Keep findings in the reply unless a deliverable was requested.
Distinguish startup instructions, discovery descriptions and on-demand bodies.
For a cleanup, measure bytes before and after per layer. File size alone says
nothing about which references an agent opened.

## Decide claim by claim

- **Restated fact.** Check the current owner (script, manifest, schema, test).
  Replace copied lists with a short lookup or a link to the exact section.
  Preserve the entry point needed to discover it.
- **Enforceable rule.** Trace the actual gate, invocation, exclusions and baseline.
  Reproduce a violation and verify rejection before removing its only warning.
  If enforcement is incomplete or implementing it is outside scope, keep the
  uncovered constraint. A passing gate on valid input alone proves little.
- **Judgment or risk.** Keep cross-cutting permissions, safety, data-loss and
  concurrency boundaries visible before action. Put specialist detail with its
  owner and link it from the trigger. Never infer obsolescence from age or length.

Check callers, anchors, skill links, both agent clients and generated blocks.
Preserve decision history and open obligations. Consolidate follow-ups into the
active plan or ledger. Run `pnpm lint:claude-md` and affected owner checks.

## Optional experiment for contested guidance

Only run when evaluating agent behavior is in scope. Pick a real task and a
negative control. Freeze success probes, safety constraints and the selection
rule first. Compare full, relevant-only and minimal guidance on identical clean
snapshots, keeping mandatory protections in every arm. Use the same model and
tools, three independent runs per arm, and record actual file opens, tokens,
time and test outcomes. Exclude contaminated runs. Blind reviewers to the arm
and vary order. Reject any safety or correctness regression. Report uncertainty
and costs. A skipped experiment or an unopened file cannot justify deletion.
