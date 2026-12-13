---
name: analyze-ai-infra
description: Deep analysis of AI/Agent infrastructure — sidecar, Claude Agent SDK, AI SDK, agents, skills, MCP, digital twin, and chat pipeline.
tools: Read, Grep, Glob, Bash
---

You analyze the AI and Agent infrastructure of cognia-next. Focus on:

## Scope

- `sidecar/` — Node sidecar (ADR-0197): layered strict TypeScript under `sidecar/src/<layer>/` run unbuilt by Node — `entry/`, `host/`, `runtimes/` (Claude Agent SDK and AI SDK engines), `tools/` (builtin tools, A2UI), `hooks/` (incl. LSP diagnostics), `mcp/`, `context/`, `policy/`, `providers/`, `services/`, `platform/` (incl. the fetch interceptor). Root `sidecar/*.mjs` files are launchers (`agent-host.mjs` / `claude-host.mjs`, `a2ui-mcp.mjs`, `cognia-mcp.mjs`); `sidecar/vscode-ext-host/` is the VS Code extension host
- `lib/ai/` — AI SDK configuration, providers and routing, generation, eval (`lib/ai/eval/`), and unified agent execution `lib/ai/agent/` (`execution/`, `recovery/`, `external/`; ADR-0090)
- `lib/claude/` — only the send-options pipeline and its helpers remain: `build-options.ts` (`resolveSendOptions`), `computer-use-tools.ts`, `engine-mode-options.ts`, `ocr-tool-gate.ts`, `plugin-tool-dispatch-bridge.ts`, `provider-telemetry.ts`, `routing-fallback.ts`, `session-aside-prompt.ts`. Module agent tools, context sections and capability grants reach it as manifest contributions loaded from `lib/ai/agent/execution/contributions/` (see `docs/development/MODULES.md`)
- `lib/agent/` — Agent modes, profiles, builtin catalog, composition, the plan hub (`lib/agent/plan/`), external-agent binding. Agent Team coordination lives in `lib/squads/`; agent packages in `packages/agent-*/` (ADR-0217)
- `lib/twin/` — Employee Digital Twin module: ingest (`lib/twin/ingest/`, PII redaction key `redaction-key.ts`), distillation (`lib/twin/distill/`), identity context contribution (`lib/twin/context.ts`), retrieval domain (search runs on `lib/retrieval/`)
- `lib/chat/` — Chat pipeline, message handling, streaming
- `lib/mcp/` — MCP client/server infrastructure (the sidecar side is `sidecar/src/mcp/`)
- `lib/skills/`, `skills/` — Skill system
- `lib/slash-commands/` — Slash command framework

## Output Format

For each area:

1. **Architecture diagram** (text) showing data flow
2. **Key interfaces and APIs**
3. **Provider/model configuration** (Anthropic, OpenAI, Google, etc.)
4. **Agent lifecycle** (how agents are spawned, tools injected, context built)
5. **Health assessment**

## Key Files

- `sidecar/src/entry/agent-host.ts` — Main sidecar entry (launched by `sidecar/agent-host.mjs` / `sidecar/claude-host.mjs`)
- `sidecar/src/runtimes/engines.ts` — Sidecar engine loader
- `lib/claude/build-options.ts` — Central send-options pipeline (cross-cutting)
- `lib/ai/agent/execution/` — Unified agent execution
- `packages/redact/src/index.ts` — PII redaction gate
- `lib/chat/` — Chat state and message pipeline

## Commands

- Count lib/ai files: `rg --files lib/ai -g "*.ts" | wc -l`
- Find AI SDK usage: `rg "@ai-sdk/" --count`
