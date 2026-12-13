# CLAUDE.md

@AGENTS.md

## Claude Code notes

`AGENTS.md` above is the single source of project instructions for every agent: change a shared rule there, never here. This section adds only what is specific to Claude Code.

- **Skills** live once in `.agents/skills/<name>/` and are symlinked as `.claude/skills/<name>`, so Codex and Claude Code share them. `codex-agent` and `codex-web-search` are Claude-only (they drive the Codex CLI). `grill-me` and `grill-with-docs` are user-invoked only (`/grill-me`); `grilling` is the one you may invoke yourself.
- **Subagents** are defined twice with the same instructions: `.claude/agents/<name>.md` and its Codex twin `.codex/agents/<name>.toml`. Change both in the same commit; `codex-web-researcher` has no twin.
- **Path-scoped rules** in `.claude/rules/` load only when you read or edit matching files: `docs.md` (`docs/**`), `rust.md` (`src-tauri/**`, `crates/**`), `modules.md` (module manifests and the module kernel).
- **Hooks** (`.claude/settings.json`): `protect-generated-files.mjs` denies edits to `docs/.source/`, `scripts/gates/i18n-baseline.json` and `pnpm-lock.yaml`; `i18n-parity-guard.mjs` rebuilds the i18n aggregates and runs the i18n gates after any edit under `i18n/messages/`. A hook failure is feedback to fix, not something to work around.
- **Questions** to the user go through `AskUserQuestion`, in Chinese (Working rule 5).
- **MCP servers** (`.mcp.json`): `context7` for library docs, `next-devtools` for Next.js 16 docs and a running dev server, `shadcn` for the component registry, and `storybook`, which only answers while `pnpm storybook` is running.
