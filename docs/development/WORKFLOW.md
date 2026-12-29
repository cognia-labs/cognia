# WORKFLOW.md

Follow [AGENTS.md](../../AGENTS.md) throughout. Start with the [task tier](#task-tiers--what-to-skip),
then read the sections that apply. Invoke shared skills as `$name` in Codex
or `/name` in Claude Code. Their source lives in `.agents/skills/` and Claude
uses symlinks in `.claude/skills/`. Keep agent definitions in `.claude/agents/`
and `.codex/agents/` in sync.

## The pipeline (canonical, full-feature path)

| #   | Stage       | Action                                                                                                                                        |
| --- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Concurrency | Identify owned paths with `concurrent-tree-safety`.                                                                                           |
| 1   | Reuse       | Search [SUBSYSTEMS.md](SUBSYSTEMS.md), the relevant ADR and live code (Working rule 1).                                                       |
| 2   | Frame       | Use `evidence-driven-dev` to distinguish observations, hypotheses and verification obligations. For product flows use `map-requirement-flow`. |
| 3   | Design      | Resolve design decisions through the [grill gate](#the-grill-gate-stage-3). Stress-test a contested decision with `doubt-driven`.             |
| 4   | Plan        | Use `cognia-tech-proposal` for reviewable designs. Update an existing plan for the same decision.                                             |
| 5   | Build       | Reproduce first, then implement with co-located tests. See [domain skills](#tooling-to-reach-for).                                            |
| 6   | Verify      | Exercise the changed path. Use `cognia-e2e`, `tauri-smoke`, `tauri-agent-debug` or `agent-browser` as appropriate.                            |
| 7   | Review      | Run `preflight` for owned changes and resolve substantiated findings.                                                                         |
| 8   | Gates       | Run the [applicable checks](#gates-stage-8) after fixes.                                                                                      |
| 9   | Finish      | Update affected owners, ADR and delivery status. Include changesets under Working rule 6. Commit only owned paths under rule 8.               |

## Keep context focused

Start at the symbol and caller. Use scoped `rg` for literals and table rows.
Expand to plans, research, reports and evidence for a relevant decision or
unresolved obligation. Confirm current behavior against the implementation.
Ask reviewers for locations, evidence and open questions. Keep raw traces in
`.cache/` and summarize the reproducible result in the owning record.

- [no-comments](../../.agents/skills/no-comments/SKILL.md) checks changed
  comments, including removals. Use the read-only `comment-reviewer` for an
  independent pass on disputed constraints.
- [no-prose](../../.agents/skills/no-prose/SKILL.md) checks changed instructions
  against their owners. Turn repeated, enforceable corrections into checks with
  actionable failures. Keep each judgment call where it affects a decision.

For Quick work keep the plan and results in chat unless a deliverable is
requested. Standard and Deep work use one active `evidence-driven-dev` ledger
per problem. Link to the design from the ledger and cite verification IDs
from the plan. Close only after checking outcomes and residuals. For a blocked
check, retain its status, owner and next action. Never bulk-close historical
records or infer acceptance from age.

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

Maintain adapted skills in `.agents/skills/<name>/` with their upstream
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
- **Agent instructions, skills or contributor workflows**: use the [focused review](#keep-context-focused)
  and stage 8. Check actual discovery and exercise changed tooling.
- **Full feature / new subsystem / architecture decision**: run all of 0–9,
  and reach for `/grill-with-docs` at stage 3 so the decision gets an ADR.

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
  - Keep design, delivery steps and glossary together in the owning plan under
    `docs/plans/` or the ADR. Link shared material from other records.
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
(visual workflows); `cognia-plugin-authoring` (plugins); `jest-gotchas`
(tests); `cognia-e2e` (E2E design).

**Reviewers for stage 7** are selected by [preflight](../../.agents/skills/preflight/SKILL.md)
from the actual diff. Use the host's available review tools for an independent
correctness check when applicable.

**Cross-cutting reuse**: the hooks at the end of `SUBSYSTEMS.md` (PII gate,
send options, capability grants, agent variants, quiet hours, typed topics,
node-only modules) and the module rules in [`MODULES.md`](MODULES.md).

---

## Gates (stage 8)

Run checks for each affected surface. Report actual results and quote relevant
errors. Do not paste full logs by default.

```bash
pnpm test -- <changed test files>          # narrow first; `pnpm test:changed` for everything your diff affects
pnpm exec eslint --max-warnings=0 <changed files>   # `pnpm lint` for the whole repository
pnpm typecheck                             # slow; run once before committing TypeScript changes
pnpm audit:colocated-tests                 # any new or edited source under components/ hooks/ lib/ src-tauri/src/ crates/
pnpm lint:i18n && pnpm i18n:build:check && pnpm i18n:sort:check   # .tsx or i18n/messages changed
pnpm audit:modules                         # a manifest, a top-level directory or a cross-module import changed
pnpm lint:static-export                    # routes, server-ish dependencies or Node built-ins changed
pnpm lint:claude-md                        # instructions, workflow, agents or shared skills
node --test scripts/gates/check-claude-md.test.mjs  # instruction gate changes
node --test .agents/skills/evidence-driven-dev/scripts/ledger.test.mjs  # ledger changes
pnpm audit:public-entry                    # public routes or root layout
pnpm build:packages                        # types-shim extractions (child tsconfig paths replace root paths)
pnpm audit:slots                           # plugin slot manifest
pnpm audit:rust-architecture               # Rust layers or app shell
pnpm audit:sidecar-architecture            # sidecar layers or public surface
pnpm sidecar:test && pnpm sidecar:typecheck   # sidecar/ changed
cargo test -p <crate>                      # Rust changed (add --features tauri-host if the crate has it;
                                           # `--manifest-path src-tauri/Cargo.toml` for the app)
pnpm docs:build                            # docs/ changed
pnpm --filter docs typecheck                # Fumadocs collection and docs types
pnpm test:coverage                         # opt-in: only when the user explicitly asks for a coverage check
```

`pnpm check:all` runs the whole gate registry (`scripts/gates/check-all.mjs`)
and prints one summary; it is slow, so use it before large merges rather than
on every change.

Gate on **no new failures in the files you touched**. A failure in a file
another session owns is pre-existing (Working rule 8): report it and move on.
The `lint-staged` hook blocks a commit only when a staged file has errors.

---

## Implementation notes

### App, UI and packages

- The root layout supplies the document, fonts and boot scripts. Application routes
  live in `app/(app)/`. Public routes use `PublicFrame`. The app frame supplies
  platform chrome to `AppRuntime`, which never imports a shell. Reuse its
  `TooltipProvider`.
- Follow [DESIGN.md](../../DESIGN.md). Import primitives directly from
  `components/ui/` and `components/ai-elements/`. Check existing components before
  adding any via shadcn. Use `cn` from `@/lib/utils` and tokens from `app/globals.css`.
  The next-intl entry is `i18n/request.ts`.
- `@/*` resolves from the app root and `@cognia/*` from package sources.
  See `pnpm-workspace.yaml` for members. Import the source-only
  `@cognia/a2ui-core/<file>` by file. `packages/feishu-protocol/` is also source-only.
- Check [Jest project routing](../../scripts/test/jest-projects.mjs) for the
  runner that owns a test. Use `@jest-environment jsdom` for Dexie, localStorage
  and window stubs in a Node suite.
  For Playwright against a static export run `pnpm test:e2e:build` then
  `pnpm test:e2e:static`.

### Desktop, mobile and sidecar

- Start with `pnpm dev` or `pnpm tauri dev`. After `pnpm build`, use
  `pnpm mobile:sync` for Capacitor or `pnpm tauri:frontend:stage` for Tauri's
  `src-tauri/resources/frontend-dist/`. Native vectors use sqlite-vec at
  `<app_data>/cognia/vectors.sqlite`. Web uses cloud storage for vectors.
- Follow ADR-0196 and `scripts/gates/rust-architecture.json`. Put logic in the
  lowest owning crate. `src-tauri/src` only assembles the app. Keep command
  shells and `AppHandle` adapters behind `tauri-host`, enabled by `src-tauri`.
  For disposable worktrees use `pnpm rust:worktree <checkout> test -p <crate> --lib`
  from the main checkout. Never aim nested Cargo at its target directory.
  See [build footprints](CI_CD.md#build-targets-and-local-measurements).
- Sidecar is a separate Node project with its own lockfile (ADR-0197).
  Preserve root `.mjs` launcher paths. Add strict, erasable TypeScript in
  `sidecar/src/<layer>/` with `.ts` relative imports and `import type`.
  Runtime `link:` dependencies need a `node` export targeting compiled `dist/`.

### External repositories and releases

- Services and wire contracts land in [cognia-services](https://github.com/cognia-labs/cognia-services)
  before bumping `integrations/cognia-services.json`. Align Cargo, both package
  manifests and lockfiles with `pnpm cognia-services:check`. Move them all to
  another commit with `pnpm cognia-services:pin <commit>`. Use
  `pnpm cognia-services:fetch` for suites reading the pinned sources.
  Only `services/workspace-runtime/` stays here.
- Release first-party plugins in [cognia-plugins](https://github.com/cognia-labs/cognia-plugins).
  Use `pnpm cognia-plugins:pin <tag>`, `pnpm cognia-plugins:sync-mirror` and
  `pnpm cognia-plugins:check`. Changes to plugin SDK, UI, contract sources,
  `types/plugin`, `app/globals.css` or dependencies in `readAuthoringDependencies`
  (`scripts/build/plugin-artifact-contract.mjs`) invalidate
  `lib/plugin/distribution/authoring-kit.json`. Rebuild from a clean checkout.
  Publishing on the external `authoring-kits` branch and updating its
  `authoring-kit.lock.json` require release authorization.
- Extend [browser operations](https://github.com/cognia-labs/cognia-browser-extension)
  only through named `hello.features` mapped in `operationFeatures` in
  `packages/companion-client/src/browser-agent-protocol.json`. The Host must
  refuse unadvertised operations (ADR-0242). Marketing lives in
  [cognia-website](https://github.com/cognia-labs/cognia-website).
- `pnpm release:version` updates the root version, changelog and app artifacts
  via `version:sync`. Only the root uses Changesets.

### Documentation site

Use [subsystem-docs](../../.agents/skills/subsystem-docs/SKILL.md) for bilingual
content, sidebar and MDX prerender pitfalls. Docs use their own `@/*` alias, `@/lib/source`
and `fumadocs-ui/provider/next`. Regenerate `docs/.source/` through docs tooling.
Preview `docs/out/` with `pnpm docs:start` after building. See [docs/README.md](../README.md).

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
