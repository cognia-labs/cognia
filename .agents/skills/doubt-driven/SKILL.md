---
name: doubt-driven
description: >-
  In-flight adversarial fresh-context review of a non-trivial Cognia decision
  before it hardens. Use for 存疑, 质疑, 证伪, 交叉审查, doubt, or 让我确认这个决定对不对;
  especially at static-export boundaries, outbound model/embedding calls, Dexie
  schema bumps, runtime wiring, Rust/Tauri concurrency, and irreversible
  protocol or storage decisions.
---

# Doubt-driven review

Hand one decision to a fresh reviewer whose job is to disprove it, while changing
course is still cheap. `preflight` and `code-review` judge finished work. This
one runs while you build, one decision at a time.

## When to use it

Use it when a decision is hard to reverse or the compiler cannot check it:

- **Static export:** anything that might need a server, a Node built-in or a
  server-only package in bundled code.
- **Outbound data:** a new prompt, embedding or cloud send.
- **Dexie schema:** an edit without a version bump is silently ignored on existing
  databases, and a shipped mistake sits on users' machines.
- **Reachability:** a component, command, plugin or initializer that must be
  registered to run. Built but never wired is this repository's most common
  defect.
- **Rust and Tauri concurrency:** a guard held across `.await`, a detached task,
  an unregistered command.
- **Unproven claims:** "this is thread-safe", "the three shells stay in sync",
  "this matches the ADR".
- **Wide blast radius:** data migration, key storage, public or wire protocols.

Skip it for renames, formatting, obvious one-line changes, reading code, or when
the user asked for speed.

Run it from the main session, because a subagent cannot start the reviewer. If
you are inside one, say so instead of reviewing yourself.

## Process

### 1. Claim

Write the decision and why it matters in two or three lines. If you can't, it is
not a decision yet.

> CLAIM: The new connector auto-reply path sends redacted text only.
> WHY: A leak goes to a third-party IM and cannot be taken back.

### 2. Extract

Prepare two things for the reviewer, without your reasoning:

- **Artifact:** the diff, the function or a short proposal. Split a change that is
  too large to read in one sitting.
- **Contract:** the rules it must satisfy. Take the clauses that apply from the
  ADR ([SUBSYSTEMS.md](../../../docs/development/SUBSYSTEMS.md) names it), the
  matching `AGENTS.md` rules and, when one exists, the evidence ledger's problem,
  constraints and "Refuted by" column. Leave its decisions out.

### 3. Doubt

Pick the reviewer whose lens fits:

| Artifact touches | Reviewer |
| --- | --- |
| Outbound LLM, embedding or connector send | `pii-gate-auditor` |
| New module, command, plugin or initializer | `wiring-auditor` |
| `src-tauri/` or `crates/` | `tauri-rust-reviewer` |
| Routes, dependencies, Node-like imports | `static-export-auditor` |
| Source that needs tests | `test-gap-auditor` |
| `.tsx` or `i18n/messages/` | `i18n-reviewer` |
| Logic, boundaries, anything else | `general-purpose` with the prompt below |

Pass the artifact and the contract only. The claim biases the reviewer toward
agreeing.

```
Find what is WRONG with this artifact. Assume the author is overconfident. Look
for unstated assumptions, unhandled edge cases, hidden coupling or shared state,
ways the CONTRACT is violated, and failure under unexpected input. Do not
validate or summarize. Report issues, or say you found none after a thorough
look.

ARTIFACT: <paste>
CONTRACT: <paste the applicable clauses>
```

**A second model.** A reviewer on the same model shares its blind spots. For a
decision that is costly to get wrong, offer the user a Codex review in Chinese
and run it only if they agree. From Claude Code use the `codex-agent` skill,
never a hand-written `codex exec`:

- a decision already in the tree: `--mode review --adversarial --scope <paths>`
- a proposal with no diff: `--mode research`, with the artifact and contract as
  the task

In a run without a user to ask, skip this and say so.

### 4. Reconcile

Read the artifact again for each finding, then classify it:

1. **Contract misread:** the contract was unclear. Fix it and repeat.
2. **Actionable:** a real defect. Fix it and repeat.
3. **Trade-off:** real, but not worth fixing. Tell the user in Chinese.
4. **Noise:** correct given context the reviewer lacked. Note it.

The reviewer lacks your context, so its disagreement is evidence and not a
verdict. If two rounds bring substantive findings and you classified none as
actionable, you are defending the decision. Stop and ask the user.

### 5. Stop

Stop when a round brings only trivial or repeated findings, after three rounds,
or when the user says to ship. Real problems still appearing in round three mean
the artifact is too big or the direction is wrong. Take that to the user.

## Related skills

- `preflight` sweeps the whole diff before a commit. Do both.
- `dexie-migration` holds the version rules a schema artifact must satisfy.
- `jest-gotchas` helps when the reviewer doubts that a test asserts anything. A
  test you watched fail for the right reason already counts as step 3 for the
  behaviour it covers.
