# WORKFLOW.md

The pipeline for turning an idea into committed, gated code in cognia-next.

It **orchestrates** the skills, subagents and gates that exist in this
repository; it does not restate the rules. The Working rules in
[`AGENTS.md`](../../AGENTS.md) (research and reuse, no simplifications,
co-located tests, i18n, language, changesets, dormancy, the shared tree)
govern every step below. Read AGENTS.md first; this file says _what to run
when_.

Skills live in `.agents/skills/` (shared by Codex and Claude Code; Claude Code
sees them through `.claude/skills/`). Invoke them with `/name` in Claude Code
or `$name` in Codex. The review and analysis subagents are defined in
`.claude/agents/` and `.codex/agents/`. Everything named below exists in this
repository; nothing depends on a personal plugin.

---

## The pipeline (canonical, full-feature path)

| #   | Stage               | Enter when…                                     | Reuse (skill / agent / gate)                                                                                                                                                               | Output                                                                         |
| --- | ------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| 0   | Concurrency check   | always: other sessions share the tree           | `concurrent-tree-safety`                                                                                                                                                                   | a safe stage/commit strategy (Working rule 8)                                  |
| 1   | Understand & reuse  | before any new code                             | [`SUBSYSTEMS.md`](SUBSYSTEMS.md) + the ADR; grep `lib/ components/ hooks/ stores/ src-tauri/ crates/`; the `Explore` and `analyze-*` agents; `context7` / `next-devtools` for library docs | proof that no equivalent exists (Working rule 1)                               |
| 2   | Frame the problem   | the request names a fix, or the size is unclear | `evidence-driven-dev` (observations vs. guessed cause vs. proposed fix, risks → verification obligations); `map-requirement-flow` for product flows                                        | the real problem, its risks and what must be verified                          |
| 3   | **Grill**           | a design exists, **before** planning            | `grilling`; the user can run `/grill-me`, or `/grill-with-docs` when the decision deserves an ADR (runs `domain-modeling`); `doubt-driven` (`/doubt`) to cross-examine one decision        | converged decisions; an ADR in `docs/content/docs/{en,zh}/adr/` when warranted |
| 4   | Plan                | the design survived the grill                   | `cognia-tech-proposal` (light/standard/heavy depth)                                                                                                                                        | a plan in `docs/plans/YYYY-MM-DD-<topic>.md`                                   |
| 5   | Build (test-first)  | executing the plan                              | the domain skills below; `jest-gotchas` before writing any test                                                                                                                            | code **plus** its co-located test (Working rule 3)                             |
| 6   | Verify behavior     | code compiles                                   | `run`; `tauri-smoke` / `tauri-agent-debug` (desktop); `cognia-e2e` (Playwright, which shells, mock or real); `agent-browser` or the Playwright MCP for a quick look                        | evidence the flow works, not just that tests pass                              |
| 7   | Review & preflight  | before claiming "done"                          | `preflight` (dispatches the six auditors the diff triggers); `/code-review`; `codex-agent` for an independent second review                                                                | one severity-ranked findings list; blockers fixed                              |
| 8   | Deterministic gates | findings fixed                                  | the gate commands below                                                                                                                                                                    | gate output pasted **verbatim** (no "should pass")                             |
| 9   | Finish              | gates green                                     | changeset when user-facing (Working rule 6); commit with `concurrent-tree-safety`'s procedure; update `SUBSYSTEMS.md`, the ADR status and the plan's status line in the same change        | a Conventional Commit containing only your paths; never `--no-verify`          |

When the evidence ledger matters (data, sync, auth, wire protocols, the three
shells, anything hard to undo), `evidence-driven-dev` keeps it under
`docs/evidence/` from stage 2 through stage 9, including residual risk and the
real outcome.

---

## UI verification

At stages 5 and 6, choose by the behavior that changes. Start with the local `shadcn` or
`ai-elements` composition and [Cognia design system](../../DESIGN.md).
Skip this table for unrelated work. A simple label correction follows the
existing localization checks unless it affects layout or accessibility.

| When the task changes…                                                  | Use                                                                                  | Evidence to keep                                                                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| A dialog, keyboard path, form or status message                         | [fixing-accessibility](../../.agents/skills/fixing-accessibility/SKILL.md)           | Localized role/name, keyboard sequence, focus return or error announcement                               |
| A panel transition, animated indicator or scrolling effect              | [fixing-motion-performance](../../.agents/skills/fixing-motion-performance/SKILL.md) | Normal, interrupted and reduced-motion behavior. Measure improvements with `optimize-cognia-performance` |
| A breakpoint, resizable pane, navigation or text fit                    | [viewports](../../.agents/skills/viewports/SKILL.md)                                 | Measured sizes, language, theme, scroll owner and reachable primary action                               |
| How a screen displays extreme values or handles delayed or missing data | [stress](../../.agents/skills/stress/SKILL.md)                                       | Reproducible normal and failing fixtures, recovery and regression check                                  |

Reuse one `cognia-e2e` path for overlapping checks. For example, feed a long
file name through a fixture, then check the row actions at 375px and the
affected breakpoint. Backend load tests use `optimize-cognia-performance`.
At stage 7 report actual checks and untested hosts. Keep stage 8 unchanged.

### Manual audits

Invoke these explicitly with `$name` in Codex or `/name` in Claude Code.
Both return evidence in chat and prepare plans on request. Keep direct
implementation tasks in the normal development flow. Preserve the manual
policy in each audit's `agents/openai.yaml` and the matching `skillOverrides`
in [Claude project settings](../../.claude/settings.json).

- [improve-react](../../.agents/skills/improve-react/SKILL.md) reviews a
  supplied React Doctor report or scans selected sources with the pinned
  local CLI. Check skipped analysis and verify warnings against callers.
- [improve-ui](../../.agents/skills/improve-ui/SKILL.md) checks one product
  surface against its governing design decisions and rendered evidence.

Maintain these six skills in `.agents/skills/<name>/` with their upstream
revision and license in `UPSTREAM_LICENSE`. Link `.claude/skills/<name>` to
`../../.agents/skills/<name>`. Keep development-only additions out of
`skills/built-in/` and the product marketplace's `skills-lock.json`.

---

## Task tiers — what to skip

Not every change earns the full 0–9. Pick the lightest lane that fits:

- **Trivial** (string or config tweak, one-line fix): skip 2–4, go straight to
  **5 → 7 → 8 → 9**. Still needs a test and passing gates.
- **Bugfix**: replace 2–4 with `evidence-driven-dev`'s diagnose path
  (reproduce, find the root cause, then fix), then **5 → 6 → 7 → 8 → 9** with
  a regression test.
- **A list of findings** (audit report, review comments, "F01–F16"): use
  `audit-fix`; it verifies each item against the code before fixing it.
- **Docs only** (subsystem docs, ADRs): `subsystem-docs`; the gate is
  `pnpm docs:build`, the only check that catches MDX prerender errors.
- **Schema change** (IndexedDB): route stage 5 through `dexie-migration`.
- **Visual workflow node or trigger**: route stage 5 through `workflow-node`.
- **Plugin**: `cognia-plugin-authoring`. First-party plugin sources change in
  cognia-plugins, not in this repository's `plugins/` copy (AGENTS.md).
- **Performance**: `optimize-cognia-performance`.
- **Full feature / new subsystem / architecture decision**: run all of 0–9,
  and reach for `/grill-with-docs` at stage 3 so the decision gets an ADR.

When unsure, over-run rather than under-run: a clean "nothing to do" is cheap.

---

## The grill gate (stage 3)

Grilling is the checkpoint between a design and a plan. Skipping it is how
unexamined assumptions become rework.

- **Trigger**: the moment a design exists and you are tempted to start
  planning or coding.
- **Variants**: `grilling` is a one-question-at-a-time interview the agent can
  start itself. `/grill-me` (same interview) and `/grill-with-docs` (also
  emits an ADR and glossary through `domain-modeling`) are started by the
  user. In Claude Code, ask each round through `AskUserQuestion`.
- **Map the output to this repository**:
  - ADRs go in `docs/content/docs/en/adr/` with a Chinese twin in
    `docs/content/docs/zh/adr/`, numbered max + 1 (`ls` the directory).
  - The design and plan go in `docs/plans/`; the glossary folds into the ADR
    or plan rather than a new top-level document.
  - A new subsystem or ADR gets its row in `SUBSYSTEMS.md`.
- **Fold the Working rules into the interview** as design questions: what
  existing code does this reuse, where do the co-located tests go, which en and
  zh-CN keys does it add, what is dormant and how is that labelled, which
  module owns it.

---

## Tooling to reach for

**Research**: `Explore`, the six `analyze-*` agents (frontend, ai-infra,
rust-core, plugins-workflows, infra-devops, testing-quality), `context7`
(library docs), `next-devtools` (Next.js 16 docs), `deepwiki` (repository
Q&A), `codex-web-search` (current external facts), `find-skills`.

**Domain skills for stage 5**: `ai-sdk`, `ai-elements`, `streamdown`
(chat and AI surfaces); `shadcn`, `next-best-practices`, `DESIGN.md` and
`maintain-cognia-design-md` (UI); `dexie-migration` (schema); `workflow-node`
(visual workflows); `cognia-plugin-authoring` (plugins); `jest-gotchas` and
`component-unit-test-completer` (tests); `cognia-e2e` (E2E design).

**Reviewers for stage 7**: `preflight` dispatches `test-gap-auditor`,
`i18n-reviewer`, `static-export-auditor`, `tauri-rust-reviewer`,
`pii-gate-auditor` and `wiring-auditor` by what the diff touches.
`/code-review` hunts correctness bugs, `doubt-driven` attacks one decision,
`codex-agent` gets a second model's review.

**Cross-cutting reuse**: the hooks at the end of `SUBSYSTEMS.md` (PII gate,
send options, capability grants, agent variants, quiet hours, typed topics,
node-only modules) and the module rules in [`MODULES.md`](MODULES.md).

---

## Gates (stage 8)

Audits don't replace the real gates. Run what your change touches and paste
the output verbatim:

```bash
pnpm test -- <changed test files>          # narrow first; `pnpm test:changed` for everything your diff affects
pnpm exec eslint --max-warnings=0 <changed files>   # `pnpm lint` for the whole repository
pnpm typecheck                             # slow; run once before committing TypeScript changes
pnpm audit:colocated-tests                 # any new or edited source under components/ hooks/ lib/ src-tauri/src/ crates/
pnpm lint:i18n && pnpm i18n:build:check && pnpm i18n:sort:check   # .tsx or i18n/messages changed
pnpm audit:modules                         # a manifest, a top-level directory or a cross-module import changed
pnpm lint:static-export                    # routes, server-ish dependencies or Node built-ins changed
pnpm lint:claude-md                        # AGENTS.md, CLAUDE.md, SUBSYSTEMS.md, agents or skills changed
pnpm sidecar:test && pnpm sidecar:typecheck   # sidecar/ changed
cargo test -p <crate>                      # Rust changed (add --features tauri-host if the crate has it;
                                           # `--manifest-path src-tauri/Cargo.toml` for the app)
pnpm docs:build                            # docs/ changed
pnpm test:coverage                         # opt-in: only when the user explicitly asks for a coverage check
```

`pnpm check:all` runs the whole gate registry (`scripts/gates/check-all.mjs`)
and prints one summary; it is slow, so use it before large merges rather than
on every change.

Gate on **no new failures in the files you touched**. A failure in a file
another session owns is pre-existing (Working rule 8): report it and move on.
The `lint-staged` hook blocks a commit only when a staged file has errors.

---

## Optional: named local URLs with Portless

Install [Portless](https://github.com/vercel-labs/portless) globally, then start
its proxy once. On macOS, the unprivileged mode serves HTTP on port 80 and
accepts only loopback clients without requesting an administrator password:

```bash
npm install --global portless
portless proxy start --unprivileged
pnpm dev:portless                 # http://cognia.localhost
pnpm docs:dev:portless            # http://docs.cognia.localhost (separate terminal)
```

The app command runs the existing `predev` preparation and retains the plugin
artifact lease wrapper. Both servers use Portless's assigned `PORT` instead
of a fixed port. Linked git worktrees receive a branch prefix automatically,
such as `http://fix-ui.cognia.localhost`.

`pnpm dev`, `pnpm docs:dev`, and Tauri keep their existing fixed-port flow.
Use the explicit commands above rather than bare `portless` at this workspace
root, which would discover and launch other workspace development scripts.

Portless remembers the proxy mode and starts it again when an app needs it.
Inspect it with `portless list` or `portless doctor`; stop it with
`portless proxy stop`. For trusted HTTPS, stop the proxy and run
`portless proxy start --https` from an interactive terminal, completing its
administrator and certificate trust prompts. The same app commands then
serve `https://cognia.localhost` and `https://docs.cognia.localhost`. Safari
may additionally require `portless hosts sync` from that terminal.
