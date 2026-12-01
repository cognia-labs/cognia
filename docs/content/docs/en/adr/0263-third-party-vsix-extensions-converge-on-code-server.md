---
title: "0263 — Third-party .vsix extensions converge on code-server; standalone Monaco shim narrows to lightweight LSP and declarative assets"
description: "Cognia converges full third-party VS Code `.vsix` extension execution onto embedded Pro IDE `code-server` (Code 1.128.0, ADR-0088) instead of chasing parity in the standalone Monaco 1.91.0 shim. The standalone shim remains supported with a frozen 1.91.0 API boundary for embedded Monaco lightweight LSP routing and declarative contributions (themes, TextMate grammars, icon themes, snippets, and language configurations)."
---

# ADR 0263 — Third-party `.vsix` extensions converge on `code-server`

**Status:** Accepted
**Date:** 2026-11-29

**Related:**
- [ADR-0044](./0044-unified-lsp-configuration): Unified LSP configuration and user-managed language servers.
- [ADR-0046](./0046-lsp-maturity): Sidecar LSP supervisor, diagnostics buffering, and install orchestration.
- [ADR-0088](./0088-pro-ide-code-server): Pro IDE (embedded `code-server`), managed per canonical project root.
- [ADR-0016](./0016-plugin-system-completion): Cognia plugin platform runtime lifecycle.

**Evidence:** `docs/evidence/2026-11-29-plugin-extension-performance-audit.md` (Plugin & Extension Performance and Architectural Gap Audit, Decision D6 / D6.1).

## Context

Cognia currently ships two distinct VS Code extension runtimes side by side:

1. **Embedded Pro IDE (`code-server`, Code `1.128.0`)** (ADR-0088, `sidecar/codeserver-agent-ext/`): runs the full upstream VS Code web workbench and native extension host in a managed loopback process per project root.
2. **Standalone Monaco `1.91.0` VS Code Shim** (`lib/plugin/vscode-shim/`, `sidecar/vscode-ext-host/`, `crates/cognia-plugin-runtime/src/vscode/`): re-implements a subset of VS Code `1.91.0` (`SHIM_VSCODE_VERSION = "1.91.0"` in `lib/plugin/vscode-shim/engine-compat.ts`) over one Node sidecar process per loaded `.vsix`, bridged through Tauri events into embedded Monaco editors.

Auditing both stacks against current third-party `.vsix` extensions revealed structural divergence:

- **Ecosystem version drift:** Modern Open VSX / Marketplace extensions increasingly declare `engines.vscode >= 1.95` through `1.128`, use newer `vscode.*` APIs (chat participants, language model tools, notebook/test controllers, custom editors, authentication sessions), and expect a single shared extension host rather than one Node process per extension (~80–150 MiB RSS each).
- **Maintenance and security surface:** Re-implementing upstream VS Code APIs inside a custom shim creates a permanent parity deficit and duplicates subtle protocol details (CSS decoration sanitization, incremental document sync, Memento durability, webview resource proxying, cancellation propagation, and crash cleanup).
- **High-value retained capabilities:** Even when full `.vsix` extensions move to `code-server`, embedded Monaco panes (Artifact preview, Canvas, quick file inspection, and lightweight editing outside Pro IDE) still benefit directly from:
  - Standalone LSP routing (`CogniaLspClient` / `LspService` in `sidecar/vscode-ext-host/src/lsp-service.ts`, ADR-0044 / ADR-0046).
  - Declarative renderer-side contributions that require **zero** Node sidecar processes: color themes, TextMate grammars, icon themes, snippets, and language configurations (`hasThemeOnlyContributions` in `lib/plugin/core/vscode-loader.ts`).

## Decision

### 1. Full third-party `.vsix` extensions converge on `code-server` (`1.128.0`)

- New third-party VS Code extension compatibility work targets embedded Pro IDE `code-server` (Code `1.128.0` and future upstream upgrades) rather than extending the standalone `1.91.0` shim.
- Extensions requiring rich workbench APIs, webview panels, multi-extension exports, debug adapters, or `engines.vscode > 1.91.0` run natively inside `code-server`'s upstream extension host.

### 2. Freeze and harden the standalone Monaco `1.91.0` shim

- The standalone shim's advertised API version (`SHIM_VSCODE_VERSION = "1.91.0"`) is **frozen**: no new `vscode.*` workbench API families will be re-implemented in `sidecar/vscode-ext-host/` or `lib/plugin/vscode-shim/`.
- The standalone shim's durable scope is narrowed to:
  1. **Embedded Monaco lightweight LSP** (`CogniaLspClient`, `LspService`, diagnostics buffer, incremental `textDocument/didChange`, request cancellation, and bounded per-device LSP sidecars).
  2. **Declarative Monaco assets** (themes, TextMate grammars, icon themes, snippets, and language configurations) loaded directly in the renderer with no sidecar process.
  3. **Legacy compatibility** for existing `1.91.0`-compatible extensions while migration tooling for `code-server` matures.
- Existing defects on the retained surface are fixed immediately rather than left to rot:
  - Coalesced document change sync and true incremental LSP range diffs (`textDocumentSync.change === 2`).
  - Batched `<style>` updates, stale per-range CSS pruning, and CSS value sanitization in `decoration-styles.ts` / `monaco-bridge.ts`.
  - Asynchronous coalesced `memento:write` disk persistence off the Rust stdout reader loop, plus LRU/idle eviction for `device_lsp_hosts`.
  - Graceful async `SIGTERM` teardown of child LSP/protocol processes in `sidecar/vscode-ext-host/src/host.ts`, cancellation wiring for all named LSP requests, hoisted egress imports, bounded webview queues/doc-pool bytes, debounced webview restoration writes, and cleanup of Monaco registrations on supervisor crash exhaustion.

## Consequences

- **Positive:** Engineering investment stops chasing a moving upstream VS Code API target in two places; third-party `.vsix` compatibility tracks upstream Code `1.128.0+` directly; embedded Monaco retains fast, low-memory LSP and theming without per-extension Node sidecar bloat.
- **Trade-off:** Users who want full third-party VS Code extensions (rich panels, debuggers, AI coding extensions targeting `>= 1.92`) use Pro IDE (`code-server`) rather than the embedded Monaco quick-editor panes.
- **Reversibility:** No existing `1.91.0` runtime code is deleted by this ADR; the freeze prevents further shim sprawl while keeping existing integrations and tests operational.
