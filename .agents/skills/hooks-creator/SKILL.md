---
name: hooks-creator
description: >-
  Author a new lifecycle Hook for cognia — either a product-bundled built-in
  command-hook script (System B, settings.json) or a plugin hook (System A,
  TS @hook / Python decorator). Make sure to use this skill whenever the user
  wants to add, scaffold, wire, or test a hook that fires on an agent lifecycle
  event (PreToolUse, PostToolUse, UserPromptSubmit, SessionStart/End, Stop,
  PreCompact, InstructionsLoaded, …), gate/deny a tool or prompt, inject context
  into a turn, or "make cognia do X automatically before/after the agent runs".
  Covers built-in hook scripts under hooks/builtin/, the lib/ai/agent/execution/hooks/
  registry, the CLI + Rust runners, and the plugin hook SDK. Use it even when the
  user only says "add a hook", "block edits to X", "auto-load context", or
  "run a check before every tool call" without naming the hook system.
---

# Hooks Creator

cognia has **two** hook systems. Pick the right one first — they have different
contracts, runtimes, and audiences.

| | **System B — built-in / settings.json hooks** | **System A — plugin hooks** |
|---|---|---|
| What | External command/webhook scripts fired by the Rust + CLI runtime | In-process JS/Python callbacks dispatched to loaded plugins |
| Author as | A self-contained `*.mjs` script + mirrored TS/Rust registry entries (or a user `settings.json` entry) | A `@hook("event")` handler in a plugin's TS/Python entry |
| Can block? | Yes, on the events whose runtime allows it, chiefly `PreToolUse` and `UserPromptSubmit` (exit 2 / `permissionDecision: deny`) | Depends on the hook (pipeline hooks transform; observers don't) |
| Runs in | Desktop (Rust) + CLI (Node). Web/mobile: command hooks no-op | Anywhere the plugin is loaded |
| Best for | Repo/policy guards shipped with the product | Plugin-specific reactions to app events |

**Decision rule:** if the user wants behavior that ships *with cognia* and gates
or augments *any* agent turn (deny a tool, inject context, enforce a budget),
build a **System-B built-in hook** (most common — start here). If the behavior
belongs to a specific plugin reacting to an app event, build a **System-A
plugin hook**.

Read `references/hook-event-catalog.md` before choosing an event. An event can
fire on one runtime and not another, and most events only observe. Confirm yours
in `lib/ai/agent/execution/hooks/entry-point-effects.ts`.

---

## Path A — a product-bundled built-in hook (System B)

This is the common case: a `*.mjs` command hook that ships with cognia and is
merged **under** the user's own settings (so users can override/disable it).

### 1. Write the script — `hooks/builtin/<domain>-<policy>.mjs`

Follow the house pattern in `hooks/builtin/*.mjs`. The script is self-contained Node
with no `lib/` imports, because it runs as a spawned subprocess in both the
desktop and CLI runtimes.

The contract, identical across the Rust and CLI runners:

- **Input:** one JSON object on **stdin**. Read it with
  `JSON.parse(readFileSync(0, "utf8"))`. Useful fields: `hook_event_name`,
  `cwd`, `session_id`, and for tool events `tool_name` + `tool_input`; the
  runtime also threads event-specific fields (e.g. `prompt`).
- **To allow:** `process.exit(0)` (optionally with no output).
- **To block** (only on an event the runtime lets a hook deny; see the catalog): write the
  human reason to **stderr** and `process.exit(2)`. Both runtimes treat exit 2
  as a block with the first stderr line as the reason. (Equivalently, on
  `PreToolUse` you may print
  `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}`
  to stdout and exit 0 — the Rust runner parses it. Prefer exit-2+stderr for
  cross-runtime parity.)
- **To inject context** (observational events like `SessionStart` /
  `UserPromptSubmit` / `InstructionsLoaded`): print
  `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"…"}}`
  to stdout and exit 0.

**Fail closed when you guard.** A built-in that can block is protective, so it
fails closed (ADR-0040, 2026-11-24 amendment): whenever it cannot finish its
check — a timeout, a check that cannot start, an invalid rule, an unreadable
rules source or payload — it blocks (exit 2) with a reason that says which way
it failed. Only "nothing is configured" allows. See `command-auth-gate.mjs`.
A built-in never loads repository text into the prompt: project instructions
reach the agent through `AGENTS.md` / `CLAUDE.md` / `.cognia/instructions/`.

### 2. Register it in both shell catalogs

Add matching entries to:

- `lib/ai/agent/execution/hooks/builtin-hooks.ts` for the renderer/CLI runtime
- `crates/cognia-hooks/src/builtin.rs` for the Rust desktop runtime

The two catalogs are intentionally mirrored; neither is generated from the
other. Keep `id`, event, matcher, script, and default-enabled state identical.
Add the TypeScript entry in this shape:

```ts
{
  id: "my-guard",            // stable id used by overrides + the settings UI
  event: "UserPromptSubmit", // must be an event that actually fires (catalog)
  matcher: "Edit|Write",     // optional, tool-scoped events only
  script: "my-guard.mjs",    // filename in hooks/builtin/
  description: "One-line: what it does.",
  defaultEnabled: false,     // every built-in is an opt-in guard
}
```

`defaultEnabled`: every built-in is a guard and defaults `false` (opt-in) so a
fresh install never unexpectedly denies a turn. The registry resolves each
id through `builtinHookOverrides` (id → enabled), so users keep final control.

### 3. Verify the existing merge seams

- **CLI:** `createHookRunner` (`cli/src/tui/runtime/hook-runner.ts`) already
  calls `buildBuiltinHookGroups` and merges it under user hooks via `loadHooks`.
  A new registry entry is picked up automatically.
- **Desktop:** `crates/cognia-hooks/src/builtin.rs` builds and merges the Rust
  catalog under user/project/local settings.
- **Override field:** `builtinHookOverrides` exists in the CLI config schema and
  the desktop settings; the Settings → Hooks "Built-in hooks" list toggles it.

### 4. Test it (required — co-located tests)

- Add spawn-smoke cases to `lib/ai/agent/execution/hooks/builtin-hooks.test.ts`: run the
  script with `execFileSync(process.execPath, [scriptPath], { input })` and
  assert exit code + stdout/stderr for the allow, block, and inject paths.
- If you added a registry entry, assert `buildBuiltinHookGroups` emits/omits it
  under the right `overrides`.
- Extend the Rust tests in `crates/cognia-hooks/src/builtin.rs` so catalog parity,
  defaults, overrides, and command construction stay covered.
- Run `rtk pnpm test -- lib/ai/agent/execution/hooks/builtin-hooks.test.ts` and
  `rtk cargo test -p cognia-hooks builtin`.

---

## Path B — a plugin hook (System A)

When the hook belongs to a plugin reacting to an app/agent event.

- **TypeScript:** register handlers in the plugin's entry; the author-facing
  types live in `packages/plugin-sdk/src/hooks/index.ts` (`PluginHooks`,
  `PreToolUseResult`, `PromptSubmitContext`, …). Dispatch happens in
  `lib/plugin/messaging/hooks-system.ts`.
- **Python:** decorate with `@hook("onMessageSend")` etc. from
  `plugin-sdk/python/src/cognia/decorators.py`; return the (possibly modified)
  payload for pipeline hooks, or nothing for observers.
- **Capability:** the plugin declares the `"hooks"` capability — see
  `lib/plugin/contracts/plugin-capabilities.ts`. Tests: extend
  `lib/plugin/messaging/hooks-system.test.ts`.

Pipeline hooks (`onMessageSend`, `onPreToolUse`) can transform/deny; observer
hooks (`onTeamStart`, `onAgentComplete`) are fire-and-forget. Keep handlers fast
and isolated — a throwing handler is recorded, not allowed to break the run.

---

## Bracketing a second-order LLM call

If you're adding lifecycle hooks around an autonomous LLM call that runs
*outside* the main agent stream (a judge, a planner, an eval), don't hand-roll
event firing — reuse the firer seam:
`lib/ai/agent/execution/hooks/lifecycle-firer.ts` (`firePreCallHooks` / `firePostCallHooks`,
`defaultLifecycleFirer`). See how `lib/goal/judge.ts` and
`lib/squads/agent-team-runtime-deps.ts` bracket their calls. The CLI backs the
same interface with `cli/src/tui/runtime/lifecycle-firer.ts`.

## Before you call it done

- The event fires, and allows the effect you rely on, on every runtime you target. A guard on an observe-only event protects nothing.
- Co-located tests cover allow / block / inject.
- Any new user-facing string (settings label, toast) has en + zh keys in the
  split sources under `i18n/messages/{en,zh-CN}/**`; `pnpm i18n:build` and
  `pnpm lint:i18n` pass.
- Run the `preflight` skill — the `wiring-auditor` confirms the hook is reachable, not built-but-dormant.
