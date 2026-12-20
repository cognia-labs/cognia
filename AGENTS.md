# Cognia agent instructions

The single source of project instructions for every coding agent in this repository. Codex reads this file directly; Claude Code reads it through `CLAUDE.md`, which imports it and adds only Claude-specific notes. Keep it under 32 KiB: Codex silently truncates project instructions beyond that (`pnpm lint:claude-md` checks the size). Put reference material in the linked files, not here.

## Project

Next.js 16 (React 19) + Tauri 2 + Capacitor 8 + TypeScript + Tailwind CSS v4 + shadcn/ui + Zustand. One static export (`out/`) feeds three shells: browser (`pnpm dev`), Tauri desktop (`pnpm tauri dev`), Capacitor mobile (`pnpm mobile:sync`). Exact versions live in `package.json`, `Cargo.toml`, `mobile/package.json` and `rust-toolchain.toml`; read them instead of trusting a number written in prose.

Reference, read on demand:

- [`docs/development/SUBSYSTEMS.md`](docs/development/SUBSYSTEMS.md): where every subsystem lives, its ADR, and the cross-cutting hooks to reuse. Grep it for the subsystem or path you need; it is too long to read whole.
- [`docs/development/MODULES.md`](docs/development/MODULES.md): module manifests, ports, topics and the `audit:modules` gates (ADR-0250 §14). Read it before adding a top-level directory or touching a `module.ts` / `module.ui.ts`.
- [`docs/development/WORKFLOW.md`](docs/development/WORKFLOW.md): the pipeline from idea to commit, and which skill, agent or gate each stage uses.
- [`docs/development/TESTING.md`](docs/development/TESTING.md) and [`docs/development/CI_CD.md`](docs/development/CI_CD.md): runners, suites and which job owns what.
- ADRs: `docs/content/docs/en/adr/` (Chinese twins under `docs/content/docs/zh/adr/`). A new ADR takes the next free number: `ls` the directory and use max + 1.

## Working rules

Hard rules. They override any default behavior. Follow [`WORKFLOW.md`](docs/development/WORKFLOW.md) for any non-trivial change.

1. **Research before implementing.** Search `lib/`, `components/`, `hooks/`, `stores/`, `src-tauri/`, `crates/` and the relevant ADR before writing new code; start with `SUBSYSTEMS.md`. Reuse, don't reimplement. A new utility, component, hook or file needs proof (grep results or paths) that no equivalent exists and a reason an existing module cannot be extended.
2. **No simplifications.** Implement the full behavior. No stubs, mock-outs, `// TODO later`, or stripped error handling, validation or edge cases. If something cannot be implemented now, surface the blocker. Never silently degrade scope.
3. **Every component ships with a unit test.** Any new or edited source file under `components/**`, `hooks/**`, `lib/**`, `src-tauri/src/**` or `crates/<crate>/src/**` needs a co-located `*.test.ts(x)` beside it, or an in-file `#[cfg(test)]` module for Rust, in the same change. Rust integration tests may live in `src-tauri/tests/`. Never put unit tests in `__tests__/` or `tests/` directories. `components/ui/` and `components/ai-elements/` are vendored: no new tests there. Enforced by `pnpm audit:colocated-tests`; its baseline (`scripts/gates/colocated-test-baseline.json`) only shrinks.
4. **Every frontend component is i18n-wired.** No hard-coded user-facing strings in `.tsx` (aria labels, placeholders, toasts and error messages count). Use `useTranslations()` / `getTranslations()` from `next-intl`. Add keys to the split sources `i18n/messages/{en,zh-CN}/**` for both locales, then run `pnpm i18n:build`, `pnpm i18n:build:check` and `pnpm lint:i18n`. The aggregates `i18n/messages/{en,zh-CN}.json` are generated, never hand-edited. `lint:i18n` has a legacy baseline: review your new strings yourself and never refresh the baseline to hide new findings.
5. **Language convention.** Internal narration (status updates, rationale, summaries, code comments) in **English**. Questions to the user (clarifications, confirmations) in **Chinese**.
6. **Changeset for every user-facing change.** Run `pnpm changeset`, select **`cognia-next`**, pick the bump (`patch` fix / `minor` feature / `major` breaking), write a one-line summary, and commit the `.changeset/*.md` with the code. Skip only for internal-only work (tests, refactors, docs, chore, CI). Release is local-only: `pnpm release:version` bumps the root version, updates `CHANGELOG.md`, and syncs every app artifact via `version:sync`. Only the root is Changesets-managed. Do not add a publish step or release Action without asking.
7. **Label intentional dormancy on all three axes.** Documented at the type, labeled inert in the UI, and pinned by a test. Any two of three is a latent bug. A module expresses dormancy with `stage: "experimental"` (see `MODULES.md`).
8. **The working tree is shared. Only touch your own changes.** Several sessions edit this checkout concurrently. Every git command names explicit paths this task modified.
   - **Commit** with `git commit --only <paths>` or `git add <paths> && git commit`. Never `git add .` / `-A` / `-u`, `git commit -a`, or stage a whole directory. The pre-commit hook runs lint-staged through `scripts/dev/lint-staged-guarded.mjs`, which takes back any file another process changed while the hook ran; still compare `git show --name-only HEAD` with your own path list after every commit and repair a difference (the `concurrent-tree-safety` skill has the procedure).
   - **Never run tree-wide state commands**: `git stash` (any form), `git checkout -- .`, `git restore .`, `git reset --hard`, `git clean`, `git rebase`, `git merge`, `git revert`, branch switches. They destroy other sessions' uncommitted work.
   - **Need a clean view?** `git show HEAD:<path>`, `git diff -- <path>`, or a separate `git worktree add`. Never reset this one.
   - **Before committing**, check `git diff --cached --name-only` and drop anything you did not author. A gate failing on someone else's file is pre-existing: report it and move on.
   - **`--no-verify` is banned.** A failed hook means fix your own files and make a new commit.

## Commands

Run from the repository root with pnpm only (one `pnpm-lock.yaml`). `package.json` owns the scripts; `predev` / `prebuild` stage bundled assets (Monaco, OCR, built-in plugins and skills, sidecars) through `scripts/build/*`, so never copy or import those assets by hand.

```bash
# App (port 3000) and docs (port 3001)
pnpm dev / build / lint / lint:fix / format / format:check / typecheck
pnpm docs:dev / docs:build            # docs:start is not a working production server (docs/reports/2026-10-20-docs-static-preview-mismatch.md)

# Jest, co-located *.test.ts(x). Pure .ts suites under lib/stores/cli/packages/types/plugins/i18n
# run in `node`; everything else, and any .ts marked `/** @jest-environment jsdom */`
# (Dexie/getDb, localStorage, window stubs), runs in jsdom
pnpm test -- path/to/file.test.ts     # narrow first
pnpm test:changed                     # suites affected by your diff vs origin/dev
pnpm test:coverage                    # opt-in only, see Testing

# Playwright E2E (tests/e2e/)
pnpm test:e2e                         # against the dev server
pnpm test:e2e:build && pnpm test:e2e:static   # NEXT_PUBLIC_E2E=1 static export, then run against out/
pnpm test:e2e:changed

# Shells
pnpm tauri dev / build / info
pnpm mobile:sync / mobile:open:ios / mobile:open:android   # after `pnpm build`

# Gates you are most likely to need (the full registry is scripts/gates/check-all.mjs)
pnpm lint:i18n / i18n:build / i18n:build:check
pnpm lint:static-export               # static-export compatibility
pnpm lint:claude-md                   # agent instruction files and SUBSYSTEMS.md match the repo
pnpm audit:colocated-tests            # Working rule 3
pnpm audit:modules                    # module ownership, direction, registries, cycles, size, vendor neutrality
pnpm audit:rust-architecture          # Rust layer map, tauri-free crates, app-shell module list (ADR-0196)
pnpm audit:sidecar-architecture       # sidecar layers, no import cycles, public surface (ADR-0197)
pnpm audit:public-entry               # app/(public) and the root layout reach no app runtime statically
pnpm audit:slots                      # plugin slot manifest
pnpm sidecar:test / sidecar:typecheck # sidecar is a separate Node project, not Jest
pnpm build:packages                   # after ANY types-shim extraction: a child tsconfig's `paths` REPLACE the root's
pnpm --filter docs typecheck          # generate Fumadocs sources, then type-check docs
pnpm dlx shadcn@latest add <component>   # check components/ui/ first; never reinstall an existing one
```

Storybook (`pnpm storybook`) is preview only: stories are not tests and do not satisfy Working rule 3.

## Architecture

| Package  | Path      | Port | Mode                                                        |
| -------- | --------- | ---- | ----------------------------------------------------------- |
| Main app | `/`       | 3000 | static export (`out/`), consumed by Tauri **and** Capacitor |
| Docs     | `docs/`   | 3001 | static export (`docs/out/`, Fumadocs), deployed separately  |
| Mobile   | `mobile/` | none | Capacitor 8 shell over `../out`                             |

- **Workspaces.** `pnpm-workspace.yaml` defines them: the root app, `docs/`, `mobile/`, `cli/`, `packages/*` and `services/workspace-runtime/`. `sidecar/` is a separate Node project with its own lockfile. `Cargo.toml` defines the Rust workspace: `src-tauri/` plus the crates under `crates/`.
- **`app/`** is the App Router, static-exported. `app/api/` does not exist at runtime: anything that needs an HTTP server lives in Tauri Rust (axum). The root layout stays lean (document, fonts, boot scripts). Routes live in two groups: `app/(app)/` (every application route) and `app/(public)/` (the share viewer, `/status`, OAuth returns), which renders inside `PublicFrame` and never reaches the app runtime (`pnpm audit:public-entry`).
- **Shell and runtime.** `app/(app)/app-frame.tsx` builds the platform chrome (`components/shell/platform-shell.tsx`, a `.mobile.tsx` variant on Capacitor) and hands it to `AppRuntime` as `shell`; the runtime never imports a shell. `TooltipProvider` is already mounted in `components/runtime/app-runtime.tsx`: do not add another.
- **UI primitives.** Import shadcn components from `components/ui/` and vendored AI Elements from `components/ai-elements/` directly. `cn()` is `@/lib/utils` (clsx + tailwind-merge). Styling is Tailwind v4 through `@tailwindcss/postcss`, oklch CSS variables in `app/globals.css`, class-based dark mode. The design system is `DESIGN.md`.
- **i18n.** next-intl via `withNextIntl("./i18n/request.ts")` in `next.config.ts`.
- **Aliases.** `@/*` is the repository root; `@cognia/*` is `packages/*/src`. `packages/a2ui-core/` and `packages/feishu-protocol/` are source-only, outside the pnpm workspace; import `@cognia/a2ui-core/<file>` by file.
- **Modules.** Every subsystem has one owner: a manifest `lib/<id>/module.ts` (`defineHostModule`) with UI parts in `components/<id>/module.ui.ts` (`defineUiModule`), or a row in `scripts/gates/module-ownership.json`. Foundation imports nothing above it, the kernel imports no module or shell, a module imports no shell (G2). Cross-module imports reach only files the target lists as `api`, or `types/**` for a type-only import (G3). A manifest declares what it uses: `dependsOn`, `tables`, `settings.keys` (G4). Settings sections, search providers, slash commands, nav entries, agent tools, context sections, prompts, runtimes, task executors, sync handlers and plugin APIs are manifest contributions, never edits to a central registry. The registries that shells read are generated and gitignored. Rules and the field-by-field map: `MODULES.md`.
- **`sidecar/`** is the Node sidecar bundled by Tauri: layered strict TypeScript under `sidecar/src/<layer>/`, run unbuilt by Node (ADR-0197). Root `sidecar/*.mjs` launchers' paths are a contract.
- **`src-tauri/`** assembles the desktop app. `pnpm tauri:frontend:stage` stages the static export from `out/` into `src-tauri/resources/frontend-dist/`, the configured `frontendDist`. Logic goes into crates (see Critical notes).
- **External repositories, pinned here.**
  - Services (signaling, share, status, identity, sync, update, diagnostics, mail) and their wire contracts live in [cognia-labs/cognia-services](https://github.com/cognia-labs/cognia-services). The app pins one revision in `integrations/cognia-services.json`; Cargo, both `package.json`s and both lockfiles must name it (`pnpm cognia-services:check`). A contract change lands there first, then a pin bump here. `pnpm cognia-services:fetch` checks the pin out under `.cache/cognia-services` for suites that read service sources. Only `services/workspace-runtime/` stays in this repository.
  - `plugins/` is a frozen copy of the first-party plugins from [cognia-labs/cognia-plugins](https://github.com/cognia-labs/cognia-plugins), pinned in `integrations/cognia-plugins.json`. Plugin changes land there and arrive as a release: `pnpm cognia-plugins:pin <tag>`, then `pnpm cognia-plugins:sync-mirror`. `pnpm cognia-plugins:check` refuses edits to the copy. A change to the plugin SDK, UI or contract sources, `types/plugin`, `app/globals.css`, or a lockfile version of the authoring kit's dependencies (`readAuthoringDependencies` in `scripts/build/plugin-artifact-contract.mjs`; the mismatch error names the package) invalidates the kit pin `lib/plugin/distribution/authoring-kit.json`: rebuild the kit from a clean checkout, publish it on that repository's `authoring-kits` branch and bump its `authoring-kit.lock.json`.
  - The browser extension lives in [cognia-labs/cognia-browser-extension](https://github.com/cognia-labs/cognia-browser-extension). Its driving profile `agent-safe-v1` is frozen: add a browser operation only as a named capability in `hello.features`, mapped in `operationFeatures` of `packages/companion-client/src/browser-agent-protocol.json` and refused by the Host for a browser that did not name it (ADR-0242).
  - The marketing site is [cognia-labs/cognia-website](https://github.com/cognia-labs/cognia-website).
- **Repository layout.** Contributor guides go in `docs/development/`, plans in `docs/plans/`, evidence ledgers in `docs/evidence/`, repository-root-context Dockerfiles in `deploy/docker/` (keep their build context at the root and update CI, Compose, gates and links when moving build inputs). `docs/README.md` explains directory ownership. Local caches and verification output go under `.cache/` when the tool takes an output path (TypeScript build info in `.cache/typescript/`, the CLI typecheck in `.cache/typecheck/`).

## Cross-cutting hooks (reuse, don't reinvent)

The full list, with paths, is at the end of `SUBSYSTEMS.md`. These apply to most features:

- **PII redaction.** `hasNoLeakingPii` in `packages/redact/src/index.ts` gates outbound LLM and embedding calls. Route any new path that sends locally derived text to a model through it.
- **Send options.** `resolveSendOptions` in `lib/claude/build-options.ts` is where module context, goals, tools and channel capability prompts converge. A module adds system-prompt text through its manifest `context`, never through a new branch there.
- **Per-run capability grants** (ADR-0198). A feature that launches an agent customises that run with an `AgentCapabilityGrantV1` passed as `capabilityGrants`; never edit the `SendOptions` a resolver returned to add or remove tools, skills, MCP servers or permissions.
- **Agent variants** (ADR-0199). Runtime code reads agents through `resolveCharacterById` / `listCharactersByIds` (which apply the variant overlay), never raw `getCharacter`.
- **Node-only modules.** Browser-unsafe dependencies and Node built-ins are stubbed through `NODE_ONLY_MODULES` in `next.config.ts`; add new ones there or the mobile bundle breaks.

## Testing

- Co-located tests and the vendored exclusions: Working rule 3. Use the repository's Jest entry point (`pnpm test`) and Playwright for E2E; do not substitute a default Vitest workflow. Before writing tests, the `jest-gotchas` skill lists this repository's traps.
- **Coverage is opt-in.** Do not run `pnpm test:coverage` or enforce a coverage threshold unless the user explicitly asks. When asked, the target is ≥90% lines, branches and functions, prioritising `lib/`, `hooks/`, `stores/` and `src-tauri/src/`. That is separate from the automated gates: `scripts/test/coverage-thresholds.json` holds per-path Jest thresholds, and full-mode PR CI checks changed files at 90% per metric. Never lower a requested target or an existing gate. Jest coverage does not measure Rust.
- Rust: `cargo test -p <crate>` for a workspace crate (add `--features tauri-host` when the crate has it), `cargo test --manifest-path src-tauri/Cargo.toml` for the app.
- Keep temporary worktrees outside this checkout. For disposable Rust verification run `pnpm rust:worktree <checkout> test -p <crate> --lib` or `pnpm rust:worktree <checkout> check -p <crate>` from the main checkout. Do not point a nested Cargo process directly at the main `CARGO_TARGET_DIR`. Cargo merges ancestor config arrays and can rebuild the entire dependency graph. Use ordinary local Cargo for ongoing edits. Inspect disk use with `pnpm --silent build:footprint --cargo-variants` and optionally enforce a local limit with `--cargo-max-mib <MiB>`.

## Commit hooks

Husky through the root `prepare` script. `pre-commit` runs `lint-staged` (eslint --fix + prettier) and `lint:i18n:staged`; `commit-msg` runs commitlint (Conventional Commits). Never `--no-verify`: fix the cause and make a new commit.

## Critical notes

- **Never remove `output: "export"`** from `next.config.ts`; Tauri and Capacitor consume `out/`. Do not introduce a dependency on a runtime Next.js server into exported functionality. `docs/next.config.ts` is a separate static export.
- **Dexie schema.** `lib/db/schema.ts` declares the whole store set as `CURRENT_SCHEMA` at `CURRENT_SCHEMA_VERSION` over frozen baselines; read the constant, never trust a number in prose. To change it: edit `CURRENT_SCHEMA`, **bump the version** (an un-bumped edit is silently ignored on existing databases), add the table to `CORE_TABLE_NAMES` in `lib/data-governance/table-catalog.ts`, run `pnpm db:governance:write`. Drop a table by setting it to `null`, never by deleting the key. Don't add `upgrade()` backfills without asking. A mismatched `storageLayout` marker is refused at boot and routed to an explicit reset; local data is not migrated. Follow the `dexie-migration` skill.
- **Native vector store.** sqlite-vec at `<app_data>/cognia/vectors.sqlite`; web mode forces cloud.
- **Sidecar code is strict TypeScript that Node runs unbuilt** (ADR-0197). New sidecar modules go in `sidecar/src/<layer>/` as `.ts` (erasable syntax only, relative imports spell `.ts`, `import type` for types), never as new `.mjs` outside a launcher. `pnpm sidecar:typecheck` and `pnpm audit:sidecar-architecture` must pass. A `link:` package the sidecar imports at runtime needs a `node` export condition pointing at compiled `dist/`, because Node refuses to strip types under `node_modules`.
- **New Rust code goes in a crate, not `src-tauri/src`** (ADR-0196). Put logic in the lowest-layer crate under `crates/` that can own it (layers in `scripts/gates/rust-architecture.json`). `src-tauri/src` only assembles the desktop app (`lib.rs`, `startup/`, window, tray and webview code, `AppHandle` adapters); a new top-level module there fails `pnpm audit:rust-architecture`. A library crate's `#[tauri::command]` shells and `AppHandle` adapters sit behind its `tauri-host` feature, which only `src-tauri` enables. The toolchain is pinned in `rust-toolchain.toml`.

## Docs workspace

- Fumadocs, exported to `docs/out/`; `docs/.next/` is a build directory, not the deployment artifact. Deploy docs separately from the app.
- `docs/app/` holds routes, `docs/content/docs/` holds MDX and sidebar `meta.json` files (bilingual: `en/` and `zh/`), `docs/source.config.ts` defines the content collection, styles use `docs/app/global.css` and `docs/postcss.config.mjs`.
- Inside docs, import the loader from `@/lib/source` (`docs/lib/source.ts`), never `@/app/source`, and `RootProvider` from `fumadocs-ui/provider/next`, not `fumadocs-ui/provider`. Docs has its own `@/*` alias scope.
- `docs/.source/` is generated and gitignored; the `collections/*` alias in `docs/tsconfig.json` resolves `collections/server` to it. `pnpm --filter docs typecheck` generates the collection before checking types, and `pnpm docs:build` is the only check that catches MDX prerender errors.

## Security and pull requests

- Local secrets go in `.env.local`; never commit `.env*` files. Only values that are safe in the client may use `NEXT_PUBLIC_*`.
- Keep Tauri permissions narrow: review `src-tauri/capabilities/*.json` and the security settings in `src-tauri/tauri.conf.json`; avoid broad filesystem access.
- A pull request states its scope and intent, the validation steps and results, screenshots for UI changes, and has a passing `pnpm lint`.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
