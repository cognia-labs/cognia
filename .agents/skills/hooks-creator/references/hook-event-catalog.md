# Hook event catalog (System B)

The 35 lifecycle events the settings.json runtime knows, where they fire, and
whether a hook on them can block. Canonical product metadata lives in
`lib/ai/agent/execution/hooks/event-catalog.ts`; wire types mirror it in
`crates/cognia-hooks/src/types.rs`, `cli/src/hooks/types.ts`, and
`lib/ai/agent/execution/hooks/types.ts`. Agent-stream classification lives in
`src-tauri/src/hooks/classify.rs` and `cli/src/hooks/classify.ts`.

**Before wiring a hook, confirm the event fires.** A hook on a dormant event is
dead code.

## Fires today — observational (can contribute `additionalContext`, cannot block)

| Event | Source |
|---|---|
| `SessionStart` | SDK `system/init` |
| `SessionEnd` | `session_ended` |
| `PostToolUse` / `PostToolUseFailure` | `tool_result` (user block); `is_error` → Failure |
| `PostToolBatch` | `tool_use_summary` |
| `Stop` / `StopFailure` | `result/success` → Stop; `result/error_*` → StopFailure |
| `SubagentStop` | `system/task_notification` |
| `SessionStart`/`Notification` | `system/notification`, rate-limit events |
| `PostCompact` | `system/compact_boundary` |
| `TaskCreated` / `TaskCompleted` | `system/task_started` / `task_notification` |
| `PermissionRequest` / `PermissionDenied` | the permission round-trip |
| `Interrupt` | SDK, once when an interrupt ends the main turn; output ignored, no matcher |

Relevant lifecycle seams also fire for **external agents** (Claude Code, Codex,
OpenCode) via the
TS bridge `lib/ai/agent/external/agent-hooks.ts`, and for the **goal judge** and
**team planning** via `lib/ai/agent/execution/hooks/lifecycle-firer.ts`.

## Fires today — blocking

| Event | Source | Block effect |
|---|---|---|
| `PreToolUse` | the `permission_request` path | Deny denies the tool (true suppression in streaming) |
| `UserPromptSubmit` | before a prompt is sent; goal/team firer pre-call | Deny aborts the prompt / judge / plan |
| `PreSkillShellCommand` | SDK, before a skill's injected `` !`command` `` runs (Claude Code 2.1.332+); matcher reads `tool_name` | Deny skips the command; `ask` / `defer` / `updatedInput` are mapped to an explicit deny (`sidecar/src/hooks/sdk-output.ts`) |

## Lit up by the ADR-0040 follow-up (this work) — now firing

| Event | Source | Notes |
|---|---|---|
| `InstructionsLoaded` | `lib/claude/build-options.ts resolveSendOptions` (renderer) | fire-and-forget observational, after the system prompt assembles |
| `ConfigChange` | `lib/ai/agent/execution/claude-settings.ts` user/project/local writers | fires after a successful settings write, with `{scope}` |
| `PreCompact` | CLI `App` `compact` effect | just before the context window is trimmed |
| `CwdChanged` | CLI `App` `addDir` effect | after `/add-dir` changes the agent's readable roots |

## Worktree lifecycle — firing on the Host (ADR-0111 decision 9, ADR-0040 F33)

| Event | Source | Payload |
|---|---|---|
| `WorktreeCreate` | managed Registry (`crates/cognia-task-workspace/src/lifecycle.rs`, sink installed in `crates/cognia-task-workspace-host/src/host_surface.rs`) after a worktree is locked and Active; the Host's manual `git_worktree_add` (same file), which the source-control panel and paired clients reach through `lib/git/commands.ts:gitWorktreeAdd` | `worktree_path`, `workspace_root`, `workspace_id` (null for a manual one), `branch`, `base` (a `WorkspaceBaseSpec`), `owner_type` (`session`/`team`/`user`/…), `owner_ref`, `source` (`managed-registry` / `worktree-panel` / `git-command`) |
| `WorktreeRemove` | Registry discard/prune; the Host's manual `git_worktree_remove` (`gitWorktreeRemove`) | same, plus `reason` (`discard`, `prune`, `cleanup`, `user`, `remove`) and, for a manual removal, `force` |

Both are session-scoped observational events (`block` ignored). `session_id`
is the owning chat session for session-owned worktrees and empty for
user-driven ones. Never fired for materialized shadows of non-Git roots.

## Still dormant (no trigger source — do NOT wire a hook here)

`FileChanged`, `Elicitation`, `ElicitationResult`, `UserPromptExpansion`,
`TeammateIdle`. These round-trip through settings but never fire; the settings
UI badges them "no trigger source yet". Add a source before relying on them.

## Payload fields by category

- **All events:** `hook_event_name`, `session_id`, `cwd`.
- **Tool events** (`PreToolUse`, `PostToolUse*`, `PermissionRequest/Denied`):
  `tool_name`, `tool_input` (and `tool_response` / `is_error` on results).
- **`UserPromptSubmit`:** `prompt`; goal/team firer also threads `phase`,
  `goalId` / `teamId`.
- **Context-injecting events** (`SessionStart`, `InstructionsLoaded`): emit
  `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"…"}}`.

## Built-in hooks shipped today

See the mirrored catalogs in `lib/ai/agent/execution/hooks/builtin-hooks.ts` and
`crates/cognia-hooks/src/builtin.rs`, plus `hooks/builtin/`:

- `pii-safety-guard.mjs` — blocks obvious PII/credentials (UserPromptSubmit + PreToolUse; default OFF).
