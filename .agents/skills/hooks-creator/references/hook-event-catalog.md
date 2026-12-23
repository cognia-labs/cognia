# Hook event catalog (System B)

The 35 lifecycle events a settings.json hook can use. Two files own the facts, so
read them instead of trusting a copy:

- **Which events exist:** `lib/ai/agent/execution/hooks/event-catalog.ts`. An event
  marked `dormant` there never fires; none is marked today.
- **What a hook may change, per runtime:**
  `lib/ai/agent/execution/hooks/entry-point-effects.ts` for the two sidecar
  runtimes (generated into `hookEntryPoints` in
  `protocol/agent-capabilities.json`), and each engine's package manifest for
  external agents.

Wire types mirror the catalog in `crates/cognia-hooks/src/types.rs`,
`cli/src/hooks/types.ts` and `lib/ai/agent/execution/hooks/types.ts`.

## Check the runtime, not only the event

An event can fire on one runtime and not on another:

| Runtime | Events |
| --- | --- |
| `claude-agent-sdk` | All 35. The SDK fires them and reads the hook's JSON output itself |
| `ai-sdk` | `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `SessionStart`, `SessionEnd`, `PreCompact`, fired by `sidecar/src/hooks/ai-sdk-lifecycle.ts` |
| External agents | What the engine's manifest declares, bridged by `lib/ai/agent/external/agent-hooks.ts` |

The effects are `deny`, `ask`, `rewrite`, `inject` and `observe`. On both sidecar
runtimes these can stop something:

| Event | Effect of a block |
| --- | --- |
| `PreToolUse` | The tool does not run |
| `UserPromptSubmit` | The prompt, or the judge or plan call behind it, is not sent |
| `Stop` | The turn continues, with the block's reason |

The Claude runtime can also block `PermissionRequest`, `UserPromptExpansion`,
`SubagentStop`, `PreModelSwitch`, `Elicitation` and `PreSkillShellCommand`. For
the last one only `deny` works: `ask`, `defer` and a rewrite count as a denial.

Output on an `observe` event is ignored. A guard on an observe-only event
protects nothing.

## Events Cognia fires itself

| Event | Source | Notes |
| --- | --- | --- |
| `InstructionsLoaded` | `resolveSendOptions` in `lib/claude/build-options.ts` | After the system prompt is assembled |
| `ConfigChange` | The writers in `lib/ai/agent/execution/claude-settings.ts` | After a settings write succeeds, with `{scope}` |
| `PreCompact` | The CLI's `compact` effect | Just before the context is trimmed |
| `CwdChanged` | The CLI's `addDir` effect | After `/add-dir` |
| `WorktreeCreate` / `WorktreeRemove` | The managed Registry and the Host's manual worktree commands | See below |
| `UserPromptSubmit` and `Stop` around goal judging and team planning | `lib/ai/agent/execution/hooks/lifecycle-firer.ts` | The payload adds `phase` and `goalId` or `teamId` |

### Worktree lifecycle (ADR-0111 decision 9, ADR-0040 F33)

| Event | Source | Payload |
| --- | --- | --- |
| `WorktreeCreate` | `crates/cognia-task-workspace/src/lifecycle.rs` once a worktree is locked and active, and `git_worktree_add` in `crates/cognia-task-workspace-host/src/host_surface.rs` | `worktree_path`, `workspace_root`, `workspace_id` (null for a manual one), `branch`, `base`, `owner_type`, `owner_ref`, `source` (`managed-registry`, `worktree-panel`, `git-command`) |
| `WorktreeRemove` | Registry discard or prune, and `git_worktree_remove` | The same, plus `reason` (`discard`, `prune`, `cleanup`, `user`, `remove`) and, for a manual removal, `force` |

Fired from the Host, both only observe. `session_id` is the owning chat session,
and empty for a worktree the user made. Shadows of folders that are not Git
repositories fire nothing.

## Payload fields

- **All events:** `hook_event_name`, `session_id`, `cwd`.
- **Tool events:** `tool_name`, `tool_input`, and on results `tool_response` and
  `is_error`.
- **`UserPromptSubmit`:** `prompt`.
- **To inject context:** print
  `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"…"}}`.

A matcher is tested against one field per event: `tool_name` for tool events,
`source` for `SessionStart`, `trigger` for the compaction events, and so on. The
list is `HOOK_MATCH_FIELDS` in `crates/cognia-hooks/src/lib.rs`, which the CLI and
sidecar share through `@cognia/hooks-kernel`. An event missing from it takes no
matcher.

## Built-in hooks shipped today

All are opt-in guards in `hooks/builtin/`, registered in
`lib/ai/agent/execution/hooks/builtin-hooks.ts` and
`crates/cognia-hooks/src/builtin.rs`: `command-auth-gate.mjs`,
`pii-safety-guard.mjs` and `tool-provenance-guard.mjs`.
