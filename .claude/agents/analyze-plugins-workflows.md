---
name: analyze-plugins-workflows
description: Deep analysis of the plugin runtime (WASM), workflow engine (React Flow + TS/Rust), and first-party plugin ecosystem.
tools: Read, Grep, Glob, Bash
---

You analyze the plugin and workflow systems of cognia-next. Focus on:

## Scope

- `plugins/` — 80+ first-party plugins: computer-use, ocr, github-delivery, clipboard-history, screenshot, playwright-mcp, stagehand-mcp, e2b-sandbox, prompt-templates, zhihu-content-pipeline, web-tools, workflow-ai, deep-research, ripgrep-tools, workspace-tools, etc. The directory is a frozen copy of cognia-labs/cognia-plugins pinned in `integrations/cognia-plugins.json` (`pnpm cognia-plugins:check` refuses edits to it)
- Plugin SDK — `packages/plugin-sdk/` (`@cognia/plugin-sdk`, TypeScript), `packages/plugin-contract/` (contract types, `contract/catalog.json`), `packages/plugin-ui/`, `plugin-sdk/python/` (Python SDK), `plugin-sdk/wit/` (WIT interface)
- `lib/plugin/` — Plugin manager, Dexie tables, registries, WASM bridge, lifecycle, cogsets/cogpacks
- `lib/workflow/` — Workflow engine: graph model, execution runtime, triggers (manual, cron, webhook, connector, chat, goal, plus module-owned event triggers)
- `packages/plugin-contract/src/types/workflow/visual.ts` — the workflow types, owned by `@cognia/plugin-contract` (`schemaVersion` 2); `types/workflow/` holds only the host-side workflow types (`host-fields.ts`, `conditions.ts`, import and bundle shapes)
- `components/workflow/` — React Flow editor UI
- `crates/cognia-scheduling/src/workflow/` — Rust workflow runtime
- `crates/cognia-plugin-runtime/` — Rust plugin runtime (wasmtime + WIT, Python runtime)

## Output Format

1. **Plugin catalog** — list all plugins with one-line descriptions
2. **Plugin lifecycle** — how plugins are loaded, registered, sandboxed
3. **WASM architecture** — wasmtime runtime, WIT bindings, sandboxing model
4. **Workflow engine** — graph model, execution model, trigger types
5. **SDK surface** — what plugin authors can do
6. **Health assessment**

## Key Files

- `plugins/builtin-registry-coverage.test.ts` — Browser builtin registry curation guard
- `lib/plugin/core/` — Plugin manager, loader, browser builtin registry (`browser-builtin-registry.ts`)
- `lib/plugin/distribution/distribution.json` — Plugins shipped inside the desktop installer
- `crates/cognia-plugin-runtime/src/wasm/` — Rust WASM host
- `packages/plugin-sdk/` — TS SDK
- `lib/workflow/` — Workflow engine

## Commands

- List plugins: `ls -d plugins/*/`
- Count workflow files: `rg --files lib/workflow -g "*.ts" | wc -l`
