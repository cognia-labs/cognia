---
title: ADR-0040 — Hooks mechanism completion
description: "Defines one capability-aware lifecycle Hook architecture for the Claude Agent SDK, Codex, OpenCode, and external agents, including native handler execution, failure policy, PII controls, recursion limits, and canonical audit events."
---

# ADR-0040 — Hooks mechanism completion

**Status:** Accepted (2026-06-01), amended (2026-08-06, 2026-08-21, 2026-09-17, 2026-11-24)
**Research record:** `docs/research/hooks-agent-fleet-gap-analysis-2026-08-06.md`

## Context

Cognia historically had two partially overlapping systems:

- in-process product/plugin hooks in TypeScript; and
- Claude-Code-style lifecycle hooks loaded from `settings.json`.

The lifecycle implementation was split again between a Rust compatibility runner, SDK events in the Node sidecar, and provider-specific external-agent bridges. That split produced duplicate execution for some built-in events, a static and incomplete event catalog, inconsistent handler support, and incomplete outbound-data and audit controls.

The 2026-08-06 review checked the pinned Claude Agent SDK `0.3.220`, local Codex `0.145.0`, and OpenCode SDK `1.17.13` against their primary upstream contracts. Claude exposes 31 hook events; the local Codex schema proves 11. Provider version strings alone do not prove which events or controls are usable at runtime.

## Decision

### One semantic core, one owner per runtime path

Every native event is normalized into Cognia's canonical hook envelope. Matching, decisions, policy, redaction, diagnostics, and audit use one semantic contract, but each runtime path has exactly one execution owner:

| Runtime path | Execution owner | Reason |
| --- | --- | --- |
| Built-in Claude Agent SDK | SDK-native hooks in the Node sidecar | The SDK supplies the complete event and decision contract; Rust must not pre-run the same event. |
| Rust compatibility/external bridge | Rust hook runtime reached through typed commands | External adapters already parse their provider protocol and reuse the shared settings/trust boundary. |
| Product/plugin hooks | Existing TypeScript dispatch | This remains a separate in-process extension API, not a second lifecycle-hook executor. |

The built-in `UserPromptSubmit` duplicate Rust pre-run is removed. Native SDK callbacks are the sole built-in lifecycle owner.

### Capability negotiation

A static provider manifest is a safety ceiling, never proof of runtime support. The effective capability set is the intersection of:

1. the audited Cognia event and handler catalog;
2. the installed runtime's probed schema or SDK surface; and
3. the selected runtime adapter's implemented controls.

The pinned Claude SDK catalog contains 31 events:

`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `Notification`, `UserPromptSubmit`, `UserPromptExpansion`, `SessionStart`, `SessionEnd`, `Stop`, `StopFailure`, `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact`, `PermissionRequest`, `PermissionDenied`, `Setup`, `TeammateIdle`, `TaskCreated`, `TaskCompleted`, `Elicitation`, `ElicitationResult`, `ConfigChange`, `WorktreeCreate`, `WorktreeRemove`, `InstructionsLoaded`, `CwdChanged`, `FileChanged`, `DirectoryAdded`, and `MessageDisplay`.

Codex installation probes `codex app-server generate-json-schema` and intersects the discovered `HookEventName` enum with Cognia's audited 11-event ceiling. Probe failure degrades to no installable Codex events instead of guessing.

### Handler contract

The canonical handler kinds are:

- `command` — local subprocess with the event JSON on stdin;
- `http` — outbound HTTP POST; legacy `webhook` remains a read-compatible alias;
- `mcp_tool` — one declared MCP tool call;
- `prompt` — one model-backed hook evaluation;
- `agent` — a bounded model-backed agent task.

Settings UI choices are filtered by the effective runtime capabilities. Unsupported kinds remain visible only with an explicit reason; they are never silently accepted as working.

### Failure and security policy

User-authored hooks fail open on timeout, process failure, network failure, or unavailable native adapters, and emit visible diagnostics. Hooks with `policyClass: "managed"` fail closed for the same conditions.

Before any `http`, `webhook`, `mcp_tool`, `prompt`, or `agent` handler receives locally derived text, Cognia redacts the serialized payload and then applies a residual deep PII check. Remaining sensitive content blocks dispatch rather than crossing the outbound boundary.

Project/local hook settings still pass the Rust-enforced trusted-workspace gate. An untrusted or unsynchronized workspace loads user-scope hooks only.

### Model-backed handlers

Native handlers run through the pinned Claude Agent SDK adapter with:

- `<hook-origin depth="1" />` injected into the prompt;
- `settingSources: []` and no nested hooks, making recursive hook execution impossible by construction;
- bounded turns (`prompt`: 1, `mcp_tool`: 2, `agent`: 3);
- a shared hook budget governor (default USD 0.25 per execution context); and
- tool narrowing (`prompt`: none, `mcp_tool`: exactly the requested MCP tool).

A depth greater than or equal to one is rejected. Budget exhaustion blocks the handler instead of starting an unaccounted model turn.

### Canonical audit

Every matched handler emits a structured canonical hook audit event containing at least:

- hook id and event;
- provider and handler kind;
- policy class and outcome;
- latency;
- whether outbound data was redacted;
- block reason or warning.

The SDK canonical-event mapper persists this as a `kind: "hook"`, `phase: "completed"` event. Logs and UI notices are projections, not the audit authority.

## Consequences

- Settings.json hooks now fire across the built-in agent and all three external agents; PreToolUse can block tools on every path.
- Project/local hooks are usable but safely gated behind workspace trust, enforced in Rust.
- No Dexie schema change (the trust table already existed).
- Limitation: external-agent tools that auto-execute without a `permission_request` can only be observed (via `tool_use_start`), not blocked — a protocol boundary, documented rather than worked around.

## Addendum (2026-08-06) — versioned capabilities and execution ownership

The original injection model above is superseded for the built-in Claude Agent SDK rail. The
sidecar now owns SDK-native hook dispatch because it is the only layer that can preserve the
SDK's event-specific inputs, outputs, concurrency, and abort behavior. Rust remains the owner of
external-agent and compatibility command execution. An event occurrence has exactly one owner;
the Rust host must not pre-run `UserPromptSubmit` and then inject the same hook into the SDK.

Hook support is a versioned capability matrix, not one global event or handler list. The pinned
Claude Agent SDK surface is checked against its 31 public events. Codex and OpenCode adapters
publish only capabilities verified from their installed runtime/client. TypeScript, Rust, CLI,
Settings, and Fleet share event identities and parity gates while retaining provider-specific
matcher, timeout, concurrency, blocking, and output semantics.

Unsupported handlers and outputs are explicit diagnostics rather than silent no-ops. Legacy
`webhook` settings remain readable as Cognia's HTTP-handler compatibility form. Every outbound
HTTP/model/MCP path is subject to the shared PII gate, and persisted traces contain only
sanitized inputs, decisions, timing, and errors.

- Built-in lifecycle hooks no longer execute twice.
- Event and handler choices follow runtime evidence rather than provider-name assumptions.
- All five current Claude handler kinds execute through a bounded, audited path.
- User customization remains fail-open, while centrally managed policy is fail-closed.
- Outbound hook handlers cannot bypass the PII gate.
- External adapters keep their protocol-specific ingestion but converge on the same semantic decisions and trust rules.
- `webhook` remains compatible for existing settings, while all new configuration writes use `http`.

## Amendment — agent scoping, plugin contribution, and rail parity (2026-08-21)

This amendment extends ADR-0040 rather than superseding it. Five defects and one
missing capability drove it; the decisions below are the ones that stand.

### What was wrong

1. **No agent identity reached any hook.** `AgentHookContext.agentId` was declared but never sent:
   `fireAgentHook` omitted it, `run_agent_hook` had no parameter for it, and the CLI firer named the
   context `_ctx`. A teammate turn, a plan step, a connector auto-reply and a plain chat turn all
   produced indistinguishable payloads. The SDK's own `agent_type` / `agent_id` populate only inside
   SDK-Task subagents, so they could not carry a cognia identity.
2. **Plugins could not contribute a lifecycle hook.** No hooks plugin API, no hook registry, and
   `BUILTIN_HOOKS` was a hardcoded array.
3. **Three matcher implementations disagreed.** Sidecar and Rust used an unanchored regex; the CLI
   split on commas only and then anchored its fallback, so an author's `"^Notebook"` matched on the
   desktop and silently matched nothing on the CLI.
4. **The CLI never had SDK-native hooks at all.** `cli/src/runtime/protocol.ts` maps `claude_send`
   straight to sidecar stdin, bypassing the host-side injection in `src-tauri/src/claude/commands.rs`,
   and the CLI never injected `sendOptions.hooks` itself. Its only engine was the reduced
   `cli/src/tui/runtime/hook-runner.ts`, wired into the TUI alone and never parsing hook stdout — so
   the default-ON `auto-context-loader` silently did nothing there, and CLI subagents and headless
   runs were hook-blind.
5. **Eight handler fields were typed but unimplemented in every runner** — `args`, `if`,
   `statusMessage`, `once`, `async`, `asyncRewake`, `shell`, `allowedEnvVars`.

### Decisions

- **Agent identity is a closed enum plus a free reference.** `HookAgentKind`
  (`chat` / `teammate` / `subagent` / `goal-judge` / `plan-step` / `connector` / `scheduler` /
  `external` / `system`) reaches hooks as `agent_kind`, with `agent_ref` carrying the specific id.
  Closed so the `agents` selector has a domain the settings UI can enumerate and validate.
- **`HookGroup.agents` is a second, orthogonal selector.** `matcher` narrows by tool, `agents` by
  producer, and they are ANDed. It applies to every event, including the matcher-less ones. An
  absent selector matches everything, so every pre-existing config is untouched; a **present**
  selector never matches an unidentified turn, which is the fail-safe direction for a guard.
  This is a cognia extension to a file real Claude Code also reads, where the unknown key is ignored
  and the group therefore runs unconditionally. The settings UI states that inline.
- **Matcher semantics canonicalize on the sidecar**, because that is the rail the built-in agent
  runs on and what users' existing Claude Code settings were written against. `hooks/matcher-conformance.json`
  is asserted by all three runners' suites, so a future divergence fails on the rail that drifted.
- **The CLI injects rather than reimplements.** It resolves its merged config once
  (`cli/src/hooks/resolve-hooks-config.ts`) and injects it into `sendOptions.hooks`, so a CLI turn
  runs the real SDK-native engine — including subagents and headless runs. `hook-runner.ts` stands
  down whenever there is a group to inject, derived from the same read so the two cannot disagree.
- **Plugins contribute through a `{ type: "plugin", pluginId, hookId }` handler.**
  `host_rpc` is NOT the transport: `answer_host_rpc` is deliberately terminal, answered in Rust and
  never forwarded to the renderer, dispatching only `jobs.*` and the agent-session-store methods.
  That is also why the plugin `onPreCompact` hook had been dead since it was written — it called a
  `preCompact` method that was never registered. The bridge instead mirrors the `plugin_tool_exec`
  round-trip: the sidecar emits `plugin_hook_exec`, Rust's default branch forwards it on
  `SIDECAR_EVENT`, the renderer answers, and `claude_plugin_hook_response` writes back to stdin.
  `onPreCompact` now rides the same channel and works.
- **Two independent gates on that handler.** Writing it into `settings.json` is the user's
  authorization; the plugin's declared `hooks:chat-intercept` capability is the plugin's — required
  only when bound to an event whose decision can deny a turn (`PreToolUse`, `UserPromptSubmit`).
  Everything else fails OPEN: absent plugin, disabled plugin, missing hook, refused permission,
  timeout and throw all resolve to a warning, never a block.
- **One plugin hook registry.** `lib/plugin/registries/hook-registry.ts` replaces the class-private
  Map plus Zustand pair, which were written together but read apart with two different liveness
  rules — so a disabled plugin kept receiving half its hooks. Enablement is read from the plugin
  store rather than mirrored, because a cached copy is how the two drifted.
- **Fire-point coverage is finished where it was a genuine omission, and labelled where it is not.**
  `lib/agent/plan/turn-driver.ts` gained the firer seam its sibling goal driver already had (a
  blocking hook PAUSES the plan rather than failing it); teammate dispatch and cognia-dispatched
  subagents now carry identity, and the latter synthesize `SubagentStart`/`SubagentStop` the SDK
  only emits for its own Task subagents. Desktop-pet proactive messages, Attention Radar and the
  text-only `runCompletionRail` fallback are NOT covered — they use a renderer-side `LlmClient` and
  would need a fourth rail — and the Hooks settings panel says so.
- **The capability tables tell the truth.** `prompt` / `agent` / `mcp_tool` ARE executable on the
  sidecar (`hook-native-executor.mjs`, cost-governed, recursion depth 1) and were reported as
  unsupported long after that shipped; the CLI's own runner really is command-only.
- **The eight unimplemented handler fields are labelled, not implemented** — typed as dormant,
  surfaced in the handler form when a config actually carries one, and pinned by a test that greps
  the runners so a future implementation forces the list to change.
- **`hook_audit` lands in traces.** The sidecar had emitted an audit per matched handler all along
  and the adapter dropped it, so "why didn't my hook fire?" had no answer anywhere. It now emits a
  span on the existing `/logs` → Traces surface. This matters more now that a group can miss for two
  different reasons.
- **The two `BUILTIN_HOOKS` registries are pinned together.** `hooks/builtin-hooks.lockstep.json` is
  asserted by both the TS and Rust suites; because `builtinHookOverrides` is keyed by id, a drifted
  id also orphaned a user's enable/disable choice on one shell.

## Amendment — `tool_provenance` on tool-scoped payloads (2026-09-17)

Tool-scoped hook payloads (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`,
`PermissionRequest`, `PermissionDenied`) now carry `tool_provenance`:
`{ kind, source, declared_by }` naming the surface and artifact that declared
the tool — `builtin` (`source: "cognia"`,
`declared_by: "builtin-tools-data.json"`), `plugin` (`source` = plugin id
resolved from the session's `pluginTools` manifest, `declared_by` = the
plugin's `plugin.json` path), `mcp` (`source` = server name, `declared_by` =
the config file / `"settings"` / `plugin:<id>` locator that declares it), or
`agent` (`source` = external agent id for bare names on an external surface;
`declared_by` absent — the agent's own config is not ours).
The field is metadata only — never arguments or secrets — and is omitted when
the event has no resolvable tool name, so hook scripts must tolerate absence.

Provenance is resolved by the layer that owns the tool surface, never by Rust:
the sidecar injects it into `identifiedInput` before payload serialization
(`sidecar/dispatch/tool-provenance.mjs`, mirror of
`lib/claude/hooks/tool-provenance.ts`), fed by `sendOptions.pluginTools`
(each entry's `manifestPath`) and `sendOptions.mcpDeclaredBy` (per-server
locators built in `resolveSendOptions`). The external-agent bridge attaches
it to the `payload` it already sends through `run_agent_hook`. The Rust
runtime stays a pass-through — it has no registry access, and `fields`
flattening preserves the key verbatim (pinned by a `#[cfg(test)]` in
`hooks/types.rs`).

The bundled `tool-provenance-guard` built-in hook (registered in both
`BUILTIN_HOOKS` catalogs + the lockstep table, default off) is the field's
first consumer: `COGNIA_DENY_TOOL_PROVENANCE` selectors
`kind` / `kind:source` / `kind:source:declared` (substring on `declared_by`)
deny matching calls, satisfying the parity plan's "one built-in hook script
consuming it" acceptance.

## Amendment — managed scope, Host trust and one failure contract (2026-11-24)

The 2026-11-24 gap audit (F01–F36, `docs/evidence/2026-11-24-agent-hooks-gap-audit.md`) and
its remediation plan (`docs/plans/2026-11-24-agent-hooks-remediation.md`) drive this amendment.
It supersedes the earlier statements on failure policy, the Rust-enforced trusted-workspace gate,
model-backed `mcp_tool` execution, and the CLI's command-only runner. The plan lands it in
batches; this section records the contract those batches build to.

### What was wrong

1. **`policyClass: "managed"` had no managed source.** Any scope could write it, a project file
   included. Only the sidecar honoured it; Rust and the CLI ignored it. "Centrally managed policy
   is fail-closed" described nothing that existed.
2. **Scope merge replaced whole blocks.** The Rust shallow merge swapped the entire `hooks` key,
   so a trusted project could make a user's guard disappear. The CLI merged project
   `builtinHookOverrides` before any trust check. One malformed file, plugin manifest or event
   entry emptied every other source (F04, F13, F28).
3. **Trust lived in three stores with three path normalizations.** They were the renderer's Dexie
   row, a Rust process mirror fed by fire-and-forget pushes, and the CLI's
   `~/.cognia/trusted-folders.json`. Revocation could be lost. A headless Host never seeded the
   mirror, while its interactive sends skipped Restricted Mode because `!isTauri()` read as web.
   Re-trusting a folder wiped the config and environment approvals stored on the same row. The CLI
   enforced no Restricted Mode, and paired clients could neither read nor grant Host trust.
4. **The runners disagreed.** Failure handling, ordering and short-circuiting differed between the
   sidecar, Rust and the CLI (F03, F10). The AI SDK runtime ignored the hooks Rust injected (F14),
   and CLI external agents received none (F05).
5. **Model-backed handlers were not bounded.** An `mcp_tool` hook asked a nested model to call
   the tool, with every merged MCP server attached (F21). Hook spend was an unreserved in-memory
   counter that parallel handlers oversold, and the configured timeout was not applied (F22).
6. **Two builtins misbehaved.** The default-on `auto-context-loader` returned untrusted project
   text, possibly twice per first turn, and duplicated the instruction loader. `cost-quota-guard`
   read a `tokensUsed` field no producer sets, so it always allowed (F01, F06).

### Decisions

- **Managed scope.** Cognia reads Claude Code's managed settings: `managed-settings.json` and the
  `managed-settings.d/*.json` files beside it (macOS `/Library/Application Support/ClaudeCode/`,
  Linux `/etc/claude-code/`, Windows `C:\Program Files\ClaudeCode\`). It takes the highest
  precedence. No lower scope can disable its hooks, and every runner executes them fail-closed. A
  file the current user can write, or replace through any directory up to the managed directory's
  parent, is not managed; it is read as user scope with a diagnostic, because any process running
  as that user, the agent included, could otherwise declare its own entries managed. A managed file
  that cannot be parsed blocks `UserPromptSubmit` and `PreToolUse` with a reason naming the file,
  where Claude Code refuses to start; one the OS will not let the runner read is skipped.
  `allowManagedHooksOnly` and `disableAllHooks` follow Claude Code's lock semantics: the strictest
  value wins, and `disableAllHooks` cannot unload managed hooks. One deliberate narrowing: a project
  or local `disableAllHooks` is ignored with a diagnostic, since those scopes may only add (Claude
  Code honours it there). MDM profiles, HKLM and server-delivered policy are out of scope.
- **`policyClass` is derived, `failClosed` is chosen.** `policyClass` is no longer read from
  config. Entries from the managed scope and the builtin protective guards (PII, command auth) are
  `managed`; everything else is `user`. A user-scope handler may set `failClosed: true` to opt into
  fail-closed execution. In project or local scope that key is ignored with a diagnostic.
- **Per-event additive merge.** Handlers from every trusted scope run in the order managed, user,
  project, local, plugin, builtin. Settings-file entries run once when the event,
  matcher, agents, tool kinds and complete handler settings agree. Object key order is immaterial.
  Header values participate only in this in-memory comparison. A plugin's copy stays. Lower scopes only add. `builtinHookOverrides` may disable a builtin only from user scope;
  project and local scope may enable one, and a builtin the managed scope enabled stays on. Each
  source loads and fails on its own: a malformed file, plugin manifest or event entry drops that
  item with a diagnostic, never its siblings. Every group carries the `source` the merge gave it,
  which decides its failure policy; the Host replaces any `hooks` value a caller puts in the send
  options, so no file or renderer can claim a source. `hooks/source-merge-conformance.json` pins
  the merge for the TypeScript kernel and Rust `cognia-hooks` alike.
- **One failure contract for every runner.** Managed and `failClosed` handlers block on timeout,
  spawn failure, an exit code other than 0 or 2, invalid output, or an unavailable adapter. Each
  block carries a distinct reason: limit reached, data unknown, credential refused, check failed or
  timed out. User handlers block on exit 2 or an explicit deny; otherwise a failure is a warning and
  the turn continues. Matched handlers of one event run in parallel and merge deny > ask > allow; no
  runner short-circuits. `updatedInput` without a decision stays undecided and never becomes
  `allow` (F20). A timeout ends the whole process group on POSIX and the process tree on Windows,
  and cancellation drops late output.
- **One Host trust file, read at decision time.** `trusted-folders.json` under `COGNIA_HOME`
  (default `~/.cognia`), shaped `{ "enforce": true, "folders": [...], "grants": {...} }`, is the
  only trust authority. Every entry carries a grant id, minted when it is written and dropped with
  it, so a revocation followed by a new grant is a new grant. Every writer (the desktop and the CLI)
  takes the lock file `trusted-folders.json.lock` around read, change and publish, so one cannot
  overwrite a decision the other confirmed. The desktop, the CLI and every agent run on one machine share it. Keys are real paths.
  A folder is covered by itself, an ancestor, or its main repository root: a worktree inherits
  through its common directory, a submodule is its own repository, and a `.git` at or above the
  home directory is ignored. A file that cannot be parsed, or is not a JSON object, restricts every
  folder and refuses writes until it is fixed. `hooks/workspace-trust-conformance.json` pins these
  rules for Rust `cognia_hooks::trust` and the CLI alike. `enforce` replaces the
  `workspaceTrust.enabled` app setting: every runner reads it, and Settings writes it through a Host
  command. `promptOnSwitch` stays an app setting, and the chat trust gate now honours it. The
  renderer asks through `workspace_trust_{status,status_list,get,grant,revoke,set_enforce}`, sent explicitly to
  the Host the work runs on (`callHostAdmin("execution", …)`: the selected remote Host, else this
  desktop), since the routing transport refuses an ambiguous host-admin call. All six sit on the
  host-admin plane and need `host.admin`, so a paired owner device
  reads and grants the trust of the Host it drives. A Host that cannot answer reads as restricted:
  a plain browser, or a device without owner standing. A multi-user Host keeps the one file:
  person-partition turns run without tools, so a per-person file would gate nothing. The Rust
  mirror, `set_trusted_workspaces`, the app setting and the Dexie trust table are removed. Config,
  environment and acceptance approvals move to `workspaceApprovals` (schema v265, accessor
  `lib/workspace/approvals.ts`). `trustedWorkspaces` is dropped without a backfill, so users
  re-trust once. An approval is written only while the Host trusts its folder, reads as absent
  while it does not, and is bound to the grant id it was made under: once trust is withdrawn,
  wherever and by whichever runner, a later grant of the folder starts without it. Revocation takes effect at
  the next tool call of a running turn. On both runtimes, and in the mandatory PreToolUse hook, the
  sidecar asks the Host about `cwd` and every additional directory before and after approval
  (`workspaceTrust.check` over host RPC, answered by the desktop supervisor and the CLI alike). From
  then on it drops project and local hook groups. The Rust store caches the file by (mtime,
  length), and a Host that does not answer restricts. Headless Hosts and the CLI enforce the same
  Restricted Mode deny set: `lib/workspace/restricted-mode.json` plus the mutating builtins.
  Project-sourced hooks, scripts and settings never run in an untrusted folder. Instruction text
  (`AGENTS.md`, `CLAUDE.md`, `.cognia/instructions/`) stays outside the trust boundary, as
  Restricted Mode already defines it. The editor LSP plane re-reads after a change this app makes,
  within 10 s of a change made elsewhere (the CLI, another device; at once when the window regains
  focus) and on a Host switch, and decides crash restarts: a server whose folder lost trust stays
  down.
- **One TypeScript kernel.** Matching, merge, the failure contract, command and HTTP handlers and
  result mapping move from `sidecar/src/hooks/` into `packages/hooks-kernel`. The package has no
  `@/` imports and ships a built `dist` to satisfy the sidecar's `link:` rule. The sidecar's Claude
  SDK and AI SDK runtimes and the CLI (built-in path, fallback firer, external agents) all use it.
  Hook types are unified in `packages/plugin-contract`. Rust `cognia-hooks` stays for its non-Node
  callers and is held to the kernel by `hooks/matcher-conformance.json` plus a failure-contract
  fixture.
- **Coverage follows one capability table.** Each adapter manifest declares per-event hook
  capability: observe, deny, ask, rewrite, inject, or unavailable with a reason. The existing
  generator writes it into `protocol/agent-capabilities.json`, which Settings, CLI `/hooks`, Fleet
  and the external-agent capability all read. Runtime probes override it per instance and are
  marked as probed. The AI SDK runtime runs `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and
  `PostToolUseFailure` (at both `gate` and `mcpGate`), `Stop`, `StopFailure`, `SessionStart`,
  `SessionEnd` and `PreCompact`. Where a managed hook cannot be enforced, the session is refused
  with the guard and agent named. A user guard on an observe-only path is labelled, not refused. The
  Host supplies a canonical `tool_kind` so builtin guards match across runtimes.
- **The table's shape.** Each entry point (an external protocol, or one of Cognia's runtimes,
  `claude-agent-sdk` and `ai-sdk`) lists per event the effects a hook has there (`observe`, `deny`,
  `ask`, `rewrite`, `inject`), or none with a reason key. It also states its `toolGate`: whether
  every tool call reaches a seam that can refuse it (`every-call`), whether an adapter can be made
  to ask for each call (`forceable`), whether only the calls the agent already asks about reach one
  (`approval-requests`), or none (`none`), and who runs the hooks (`sdk`, `host`, `provider`). An
  event a row does not list has no seam. Protocol rows live in the adapter manifests
  (`hostBridgeHookEffects`), Cognia's own in `lib/ai/agent/execution/hooks/entry-point-effects.ts`;
  the generator writes both into `protocol/agent-capabilities.json`.
- **Managed hooks an external agent cannot run on its own (D24).** At connect the Host asks which
  managed events apply to the agent (`managed_hook_events` on the desktop, the CLI's hook plane in
  the CLI). Each must fire on that entry point, and a guard event (`PreToolUse`,
  `UserPromptSubmit`, `PermissionRequest`) must be able to deny there. A managed `PreToolUse` on a
  `forceable` row starts the agent with hook checks: OpenClaude stops granting its own calls, Pi's
  extension turns `allow` into `check`, and OpenCode V2's rules turn `allow` into `ask` for
  everything except Cognia's own tools. Each such ask is marked `hookCheck`, and the Host grants it
  once the hooks pass, without asking anyone. Only an agent launched with hook checks may mark an
  ask that way. On an `approval-requests` or `none` row the agent is refused before it starts
  (`managed_hook_unenforceable`), naming each event and why. Codebuff is refused: its SDK only asks
  about calls it would have asked about anyway. A Claude Code agent reads and enforces managed
  settings itself and is exempt. Managed settings are read at connect, so a change applies from
  the agent's next connect. On the host bridge, `UserPromptSubmit` may deny a prompt or add
  context to what the agent is sent. A tool call runs `PreToolUse` first, then `PermissionRequest`
  (awaited, may deny); a hook-check ask skips `PermissionRequest`, since no person is asked.
- **Cognia's tools, run for an external agent, run the settings hooks.** The tool host that serves
  Cognia's tools to an external agent holds each call as the built-in agent's calls are held: the
  sidecar's tool host on the desktop (the Host injects the folder's effective hooks into the lease)
  and the CLI's tool-host broker. `PreToolUse` runs after the plugin hooks and may deny, rewrite,
  allow an ordinary ask or force one. `PostToolUse` or `PostToolUseFailure` may rewrite or add to
  the result, and the context a `PreToolUse` hook added reaches the agent with that call's result.
  A lease a paired device runs on its own machine does not run the Host's hooks.
- **A plugin handler that decides needs the intercept permission.** A settings.json handler of
  type `plugin` needs its plugin to declare `hooks:chat-intercept` on every event where its result
  can change the run: each event whose Claude Agent SDK cell has an effect beyond `observe`, and
  any event the table does not name. Before, only `PreToolUse` and `UserPromptSubmit` were held to
  it. Without the permission the binding is refused with a visible reason and never runs as an
  observer. `ctx.hooks.requiresInterceptPermission` answers by the same rule.
- **Model-backed handlers.** `mcp_tool` calls the one declared tool directly, without a model, and
  connects only its server (`sidecar/src/mcp/client/call-tool.ts`, still behind content safety and
  worker admission). `prompt` runs one turn with no tools and no MCP servers. `agent` keeps a
  nested query whose tool and MCP surface is the parent run's, and PreToolUse rejects tools outside
  the handler's `allowedTools`. Each model-backed handler reserves its cap before the query and
  settles actual spend afterwards; an unconfirmed stop charges the whole hold. A reservation takes
  everything left, so a sibling that arrives meanwhile waits for it to settle instead of reading the
  same balance (`sidecar/src/shared/hold-pool.ts`). Two pools are reserved from: the hooks' USD
  0.25 cap, and the turn's token budget, which the turn's own model requests charge too. The
  configured timeout is the query deadline: by default 30 s for `prompt` and `mcp_tool` and 60 s
  for `agent`, at most 600 s.
- **How a command runs is one table.** `hooks/runner-conformance.json` fixes, for the TypeScript
  kernel and the Rust runner alike, which input field an event's matcher reads, the timeouts (a
  synchronous command defaults to 5 s, capped at 30 s; an `async` one gets 600 s as both default and
  cap), the working directory and what a deadline ends. A command runs in the session's folder
  while the Host trusts it and in the home directory otherwise, so a repository's own configuration
  never runs through a user's hook; a folder that no longer exists does not start it. A command is
  its own process group (POSIX) or process tree (Windows): a timeout, a cancellation and an `async`
  command's deadline end the whole tree, and late output is dropped. A cancelled run starts no
  plugin handler, and one already waiting ends as aborted. The Rust matcher uses `fancy-regex`, so
  lookahead and backreferences match as in JavaScript. The Rust runner has a deadline but no
  cancellation, and its `\d` and `\w` match Unicode where JavaScript matches ASCII.
- **What a hook returns is checked for personal data once, before anything sees it.** The kernel's
  `piiSafeHookDecision` runs before a decision is logged, shown as a chat notice or returned, on the
  sidecar, the CLI and the desktop's external-agent plane. When a detector finds data the redaction
  gate would not let leave in the block reason, the added context or a rewritten input or output,
  the call is blocked with the gate's reason and the context and both rewrites are dropped. Warnings
  are redacted one by one, logs keep only a warning's fixed phrase, and audit reasons and async
  failure reports are redacted too.
- **A plugin root is written for the quote around it.** A plugin's command names its own files
  through a root token. The collector scans the command with the shell's quoting rules and writes
  the install directory quoted whole outside any quote and escaped for the author's quote inside
  one, so `"${CLAUDE_PLUGIN_ROOT}/scripts/my hook.sh"` stays one argument and a directory with
  spaces, quotes or `$` never splits, expands or ends a quote. `hooks/plugin-root-binding.json`
  holds the cases for the CLI's collector and the desktop's. On Windows the Rust runner hands
  `cmd.exe /d /s /c "<command>"` the text as written, like Node's `shell: true`. A `%` in a Windows
  root is written as is, since nothing keeps it literal inside a quoted `cmd /c` argument.
- **Lifecycle events come from the entry that settles them.** An external agent's session reports
  `SessionStart` once and `SessionEnd` only when the agent says so or the Host closes, deletes or
  disconnects it, or the process exits. Each turn ends in `Stop`, or in `StopFailure` with Claude's
  `error` vocabulary and `error_details`; a cancelled turn reports neither. Every payload says
  whether the agent reported the event or the Host synthesized it (`event_source`), and an event an
  agent only reports to hooks shows as observed in the chat notice. Every run-scoped workflow hook
  receives a trailing `WorkflowHookRun` (`runId`, `attempt`, `source`, and `outcome` on
  completion). `onWorkflowStart` fires once an executor holds the run, never for a run that is
  already finished or held elsewhere. A step a resume restores reports `source: "replay"`. Every end
  the executor writes reports `onWorkflowComplete` once, cancellation included. A Cognia-dispatched
  subagent is bracketed by `SubagentStart` and `SubagentStop` on the built-in and the external
  route, a thrown run included. `WorktreeCreate` and `WorktreeRemove` for a manual operation come
  from the Host's own `git_worktree_add` / `git_worktree_remove`, which the desktop command and a
  paired client's RPC both run, with the registry's payload (`base` is a `WorkspaceBaseSpec`).
- **Tool kinds.** `hooks/tool-kinds.json` maps every runtime's native tool names, an adapter's
  declared category and Cognia's own `mcp__cognia-tools__` tools onto ACP's kinds (`read`, `edit`,
  `delete`, `move`, `search`, `execute`, `think`, `fetch`, `other`). A declared kind wins unless it
  is `other`; the native name decides next. The kernel and the Rust runner run the same cases, tool
  events carry `tool_kind`, and a group's `toolKinds` selector narrows by kind next to `matcher`.
  `command-auth-gate` selects `execute`, so it guards every agent's shell; user matchers still
  test the native name. The table is published as `hookToolKinds` in
  `protocol/agent-capabilities.json`.
- **Fleet supports OpenCode 2 only.** The plugin uses OpenCode 2's plugin API and installs as
  `<config>/plugins/cognia-fleet.js`, where `<config>` is `$OPENCODE_CONFIG_DIR`,
  `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode` on every OS. OpenCode 2 loads it without a
  config edit. Install refuses a file Cognia did not write and any OpenCode that is not 2.x, and
  the plugin trusts the listener's certificate explicitly. Each prompt is delivered under an
  OpenCode message id fixed when it is queued. OpenCode 2 admits a repeated id in the same session
  once and has no way to look a message up, so a delivery whose outcome is unknown is sent again
  under the same id. Each lease has a generation: an acknowledgement from any lease settles the
  prompt, and a refusal from an earlier lease is ignored. A prompt whose delivery cannot be
  confirmed, or whose id collides, waits in Settings → Fleet for a person to resend or discard it.
  OpenCode forms cannot be answered through the plugin API.
- **Fleet's controls follow a live instance.** OpenCode controls are kept per agent and instance
  pid, so two `opencode` servers keep their own, and an instance that has not polled for commands
  or announced itself for 60 s loses them. A Codex install reads as installed only while its
  forwarder exists, matches what this build writes, and is executable.
- **Codex's events are one table.** `hooks/codex-hook-events.json` lists the 14 events Codex runs
  from `hooks.json`, each with its Cognia equivalent (none for `PreModelRequest`,
  `PostModelRequest` and `Interrupt`) and how Fleet forwards it. Fleet's installer, the hook
  runtime manifest and plugin conversion read it. The schema probe compares names ignoring case,
  because Codex's schema spells them in camelCase. The capability table publishes the SDK version
  it was written for in `hookRuntimeVersions`, and Settings shows each event's effect on every
  entry point from the table.
- **Every configured entry has a stable id, and every fire reports each one.** An entry is one
  handler of one group of one event. Its id is `hk_` and the FNV-1a 64 hash of the canonical JSON
  of the event, the group's source, origin and selectors, and the handler with header values left
  out. The kernel and the Rust runner compute it alike, pinned by
  `hooks/entry-id-conformance.json`. Each fire reports one record per entry: `unmatched` and by
  which selector, `skipped` and why, or `ran`, with what it decided and whether that took effect.
  The effect is read from the entry point's cell in the capability table, by the reader that knows
  where the event ran. The records carry no hook output and no origin path, and all of them land
  as trace spans. The Rust runner reads each handler on its own, so one it cannot read is reported
  invalid instead of dropping its group.
- **The CLI `/hooks` panel lists what runs.** It reads hooks through the resolver the CLI's runner
  uses (managed, user, project, local, plugin and built-in), one row per entry under its id, and
  states each event's effect on the agent the CLI drives.
- **Builtins.** `auto-context-loader` (both entries) and `cost-quota-guard` are deleted. Quotas
  belong to the ADR-0243 run ledger. The remaining builtins are `pii-safety-guard` (prompt and
  tool), `tool-provenance-guard` and `command-auth-gate`. Bundled scripts resolve only from the
  install's `hooks/builtin/` resource directory, checked by a gate. It is declared as the resource
  glob `../hooks/builtin/*.mjs`, which the bundle places under `_up_/hooks/builtin`, because Tauri
  cannot mix the array and map resource forms. The process-cwd fallback is deleted, and the
  source-tree fallback exists only in debug builds. Built-in scripts run on the runner's own
  runtime: the Node the sidecar runs on, or the CLI binary itself. They never use a `node` found on
  `PATH`, and probing for `node` only diagnoses user hooks.
- **Settings writes.** One Host command, `patch_claude_settings`, writes `hooks.<event>` or
  `builtinHookOverrides.<id>` in one scope's file. Each field carries the value the caller read, so
  the revision is checked per field. Under a process lock and a file lock in `~/.cognia/locks/`,
  the Host reads the file again. Disjoint fields merge; a field changed since the read refuses the
  patch; a file that cannot be read as settings is never written. The whole-document writers are
  removed, and the `env` writer takes the same locks. The editor, the built-in toggles, the Fleet
  installer and settings import all patch fields. The panels stay locked until their read
  succeeds and offer a reload on a conflict. `fs_atomic` gives each write its own temp file, keeps
  the original file mode, and serializes the drift check through publication per file in one
  process.
- **No compatibility layer.** These semantics replace the old ones directly. The settings.json
  field shapes do not change, so nothing migrates. The contract changes (`failClosed`, derived
  `policyClass`, unified hook types, workflow run and attempt identity) ship in one authoring-kit
  repin.

### Consequences

- A project can no longer remove or weaken a user or managed guard. Nothing project-sourced runs in
  an untrusted folder on any shell.
- Managed hooks run the same way on every runner, and a session is refused where one cannot run.
- Sessions on the AI SDK runtime and CLI external agents run settings hooks.
- An external agent that cannot be made to run a managed hook is refused before it starts. On a
  machine with a managed `PreToolUse` guard, that is every external agent except Claude Code,
  OpenClaude, Pi and OpenCode V2.
- After the trust store moves, users trust their folders again once and re-approve workspace
  config and environments.
- Turning trust enforcement off applies to the whole Host: the CLI and every agent run, not only
  the desktop's own sends.
- A plain browser, or a paired device without owner standing, sees every folder as restricted.
- Plugin authors see the new contract fields only after the next authoring-kit repin.
- An `async` command hook ends at 600 s; Claude Code never ends one.
- A command hook in an untrusted folder runs in the home directory, so a hook that relies on a
  relative path works only where the Host trusts the folder.
- Model-backed hooks cost what they reserve until they report, so a stop that never reports spends
  the whole remaining cap.
- A workflow hook receives one more argument, and a Python plugin, which gets the arguments packed
  in an array, sees one more element.
- A worktree a paired client adds or removes reports its hooks on the Host, and the payload's
  `base` replaces `base_ref`.
- Fleet no longer installs into OpenCode 1. An OpenCode prompt whose delivery cannot be confirmed
  waits for a person instead of being sent twice.
- A Codex install written by an earlier build reads as stale until it is installed again.
- Every fire records every configured entry of its event, unmatched ones included, so the trace
  grows with the number of configured hooks.
- On the Host's runner, a handler it cannot read now fails under its source's policy, so one from a
  managed scope blocks. Before, its whole group was silently skipped.

## Primary sources

- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
- [Claude Code managed settings](https://code.claude.com/docs/en/managed-settings)
- [Claude Agent SDK TypeScript](https://github.com/anthropics/claude-agent-sdk-typescript)
- [Codex advanced configuration: hooks](https://developers.openai.com/codex/config-advanced/#hooks)
- [OpenAI Codex](https://github.com/openai/codex)
- [OpenCode](https://github.com/anomalyco/opencode)
