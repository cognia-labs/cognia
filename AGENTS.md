# Cognia agent instructions

Shared by Codex and Claude Code through `CLAUDE.md`. Keep the root under 32 KiB and leave room for nested instructions. Run `pnpm lint:claude-md` after changes. Keep task-specific guidance with its owner.

## Project

Next.js App Router, React, TypeScript, Tailwind, shadcn/ui and Zustand. Browser, Tauri and Capacitor share one static export (`out/`). Check versions and scripts in the owning manifests. Use pnpm only, from the root. Let `predev` and `prebuild` stage assets. Never copy them by hand.

For non-trivial changes follow [WORKFLOW.md](docs/development/WORKFLOW.md). Start with the [task tier](docs/development/WORKFLOW.md#task-tiers--what-to-skip) and read the relevant sections. Use [docs/README.md](docs/README.md) for repository layout and document ownership. Use `.cache/` for local verification output.

## Working rules

1. **Research before implementing.** Grep [SUBSYSTEMS.md](docs/development/SUBSYSTEMS.md) for the matching row and check the relevant ADR. Search `lib/`, `components/`, `hooks/`, `stores/`, `src-tauri/` and `crates/`. Before adding a file, hook, utility or component, cite paths or search results showing why existing code cannot be reused or extended.
2. **Implement the full behavior.** Preserve validation, errors and edge cases. No stubs, mock implementations or deferred work in place of required behavior. Surface blockers.
3. **Ship tests in the same change.** New or edited source under `components/`, `hooks/`, `lib/`, `src-tauri/src/` or `crates/<crate>/src/` needs a sibling `*.test.ts(x)` or in-file Rust `#[cfg(test)]`. Rust integration tests may use `src-tauri/tests/`. No unit test directories, Storybook substitutes or new tests under vendored `components/ui/` and `components/ai-elements/`. The `pnpm audit:colocated-tests` baseline only shrinks.
4. **Localize every frontend component.** Use next-intl `useTranslations()` or `getTranslations()` for all visible and accessible text, including errors. Add both `i18n/messages/{en,zh-CN}/` split sources. Run `pnpm i18n:build`, `pnpm i18n:build:check` and `pnpm lint:i18n`. Never hand-edit aggregates or refresh the baseline to hide findings. Review new strings manually.
5. **Language.** Narrate and write code comments in English. Ask questions and report results in Chinese.
6. **User-facing changes require a changeset.** Run `pnpm changeset` for `cognia-next` (patch fix, minor feature, major breaking). Include a one-line summary and ship the file with the change. Skip only internal work. Releases stay local. Ask before adding publication or a release Action.
7. **Intentional dormancy** requires type documentation, an inert UI label and a test. Mark dormant modules `stage: "experimental"`.
8. **The tree is shared.** Use `concurrent-tree-safety` and explicit task paths. Inspect staged files before committing. Preserve others' changes and staging, using a private index if needed. Use `git commit --only -- <paths>` or explicitly stage only owned files. Compare `git show --name-only HEAD` to your paths after each commit and repair discrepancies.
   - Never use `git add .`, `-A`, `-u`, stage directories, use `git commit -a` or bypass hooks (`--no-verify`). Fix hook failures in your files and make a new commit. Report unrelated failures.
   - No stash, tree-wide checkout or restore, hard reset, clean, rebase, merge, revert or branch switching. Inspect `git show HEAD:<path>` or use a separate worktree outside this checkout.

## Find and verify

- Prefer symbol definitions and callers for implementation questions. Use scoped text search for literals, comments and history. Follow links to a relevant plan or ledger when needed. Verify current behavior against code and tests.
- During `preflight`, use `no-comments` on changed comment hunks and `no-prose` on agent guidance. Preserve contracts and unenforced safeguards. Skip unrelated audits.
- Use [stage 8](docs/development/WORKFLOW.md#gates-stage-8) for checks, [TESTING.md](docs/development/TESTING.md) for suites and [CI_CD.md](docs/development/CI_CD.md) for CI. Start with `pnpm test -- <file>` (Jest, see `jest-gotchas`), then relevant Playwright flows. Sidecar and Rust have separate runners.
- **Coverage is opt-in.** Only run `pnpm test:coverage` or enforce a coverage target when requested. Then target ≥90% lines, branches and functions, prioritizing `lib/`, `hooks/`, `stores/` and `src-tauri/src/`. Jest does not measure Rust. Never lower existing CI thresholds or requested targets.
- PRs need passing `pnpm lint`, scope, intent, actual validation results and screenshots for UI changes.

## Architecture and safety

- **Static export.** Keep `output: "export"` for app and docs. No runtime Next.js server or `app/api/` dependency. HTTP services belong in Rust/axum. Keep the root layout lean and `app/(public)/` isolated from the app runtime. Stub new Node-only dependencies in `NODE_ONLY_MODULES` in `next.config.ts`.
- **Modules.** Read [MODULES.md](docs/development/MODULES.md) before new top-level directories, manifests, ports or topics. Contribute via the owning `module.ts` or `module.ui.ts`. Respect declared APIs and dependencies. Never edit generated registries.
- **Agents.** See [cross-cutting hooks](docs/development/SUBSYSTEMS.md#cross-cutting-hooks-reuse-dont-reinvent). Route locally derived text through `hasNoLeakingPii` before outbound LLM or embedding calls. Add prompt context via manifest `context`. Pass per-run `AgentCapabilityGrantV1` through `capabilityGrants`. Never mutate resolved `SendOptions`. Read variants with `resolveCharacterById` or `listCharactersByIds`, never raw `getCharacter`.
- **Data.** Follow `dexie-migration`. Change `CURRENT_SCHEMA` and bump `CURRENT_SCHEMA_VERSION` together, update `CORE_TABLE_NAMES`, then run `pnpm db:governance:write`. Use `null` for drops. Ask before adding `upgrade()` backfills. Preserve the explicit reset for mismatched `storageLayout`.
- **Security.** Secrets belong in `.env.local`. Never commit `.env*` or expose secrets via `NEXT_PUBLIC_*`. Keep Tauri permissions narrow and review capabilities and security configuration.
- **Version checks.** Add or keep one only if you can name what a reader would misread, corrupt or wrongly do without it. Otherwise derive the value or drop the check. Before the first stable release only databases, saved settings and synced data must upgrade ([ADR-0284](docs/content/docs/en/adr/0284-a-version-check-names-the-failure-it-prevents.md)).
- **For UI, platform, package, integration or docs work**, read the matching [implementation notes](docs/development/WORKFLOW.md#implementation-notes). New Rust logic belongs in crates. Sidecar runs unbuilt TypeScript. Services and plugins are pinned externally. Never edit the `plugins/` mirror directly. The browser extension's `agent-safe-v1` profile is frozen.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
