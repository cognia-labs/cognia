/**
 * The plugin contract's share of `lib/ai/agent/execution/hooks/types.ts`, which re-exports these.
 */
/** Claude Agent SDK 0.3.336 lifecycle events. */
export type HookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "UserPromptSubmit"
  | "Stop"
  | "Setup"
  | "SubagentStart"
  | "SubagentStop"
  | "SessionStart"
  | "SessionEnd"
  | "Notification"
  | "PreCompact"
  | "PostCompact"
  | "TaskCreated"
  | "TaskCompleted"
  | "PermissionRequest"
  | "PermissionDenied"
  | "WorktreeCreate"
  | "WorktreeRemove"
  | "FileChanged"
  | "DirectoryAdded"
  | "CwdChanged"
  | "InstructionsLoaded"
  | "ConfigChange"
  | "Elicitation"
  | "ElicitationResult"
  | "PostToolBatch"
  | "PostToolUseFailure"
  | "StopFailure"
  | "TeammateIdle"
  | "UserPromptExpansion"
  | "MessageDisplay"
  | "PreModelSwitch"
  | "PostModelSwitch"
  | "Interrupt"
  | "PreSkillShellCommand"

export type HookShell = "bash" | "powershell"

/**
 * A type, not an interface: the hook kernel every runner shares reads handlers
 * as open records (`@cognia/hooks-kernel` `HookHandler`), which only a type
 * alias is assignable to (`kernel-types.test.ts` pins it).
 */
export type HookHandlerCommon = {
  /**
   * Permission-rule filter evaluated on tool events (`PreToolUse`, `PostToolUse`,
   * `PostToolUseFailure`, `PermissionRequest`, `PermissionDenied`,
   * `PreSkillShellCommand`), e.g. `"Bash(git *)"`, `"Edit(*.ts)"`,
   * `"WebFetch(domain:example.com)"`, or `"mcp__github__create_pr(repo:acme*)"`.
   */
  if?: string
  /**
   * Claude Code failure policy (`"continue"` default, `"block"` to fail closed
   * when this hook cannot run or errors). Honored in the user scope on blocking
   * events (ignored for `async` hooks and on `Stop`, `SubagentStop`,
   * `TaskCompleted`, `TeammateIdle`, and for `mcp_tool` also `Setup`,
   * `SessionStart`); managed and built-in hooks always fail closed.
   */
  onFailure?: "continue" | "block"
  /** Timeout in seconds, matching the upstream settings.json contract. */
  timeout?: number
  /** DORMANT — see {@link DORMANT_HOOK_HANDLER_FIELDS}. */
  statusMessage?: string
  /** DORMANT — see {@link DORMANT_HOOK_HANDLER_FIELDS}. */
  once?: boolean
  /**
   * Block when this hook fails to reach a decision — a timeout, a crash, an
   * exit code other than 0 or 2, an endpoint that errors or cannot be reached
   * — not only when it exits 2 or answers deny. A cognia extension, honoured
   * only in the user scope (`~/.claude/settings.json`, the cognia config); a
   * project, local or plugin entry that sets it is ignored with a diagnostic.
   * Managed and built-in hooks always fail closed (ADR-0040, 2026-11-24
   * amendment, D04).
   */
  failClosed?: boolean
}

export type HookHandler =
  | (HookHandlerCommon & {
      type: "command"
      command: string
      /** DORMANT — see {@link DORMANT_HOOK_HANDLER_FIELDS}. */
      args?: string[]
      /**
       * Fire-and-forget: the runner spawns the command detached, pipes the
       * payload on stdin, and never waits for exit. The process may outlive
       * the turn; its output can neither block nor inject context, so an
       * `async` handler never denies a tool call. Honoured on every rail
       * (sidecar, Rust, CLI).
       */
      async?: boolean
      /** DORMANT — see {@link DORMANT_HOOK_HANDLER_FIELDS}. */
      asyncRewake?: boolean
      /** DORMANT — see {@link DORMANT_HOOK_HANDLER_FIELDS}. */
      shell?: HookShell
    })
  | {
      /** Legacy Cognia alias. Writers should migrate this to `http`. */
      type: "webhook"
      url: string
      headers?: Record<string, string>
      /** DORMANT — see {@link DORMANT_HOOK_HANDLER_FIELDS}. */
      allowedEnvVars?: string[]
      timeout?: number
      failClosed?: boolean
    }
  | (HookHandlerCommon & {
      type: "http"
      url: string
      headers?: Record<string, string>
      /** DORMANT — see {@link DORMANT_HOOK_HANDLER_FIELDS}. */
      allowedEnvVars?: string[]
    })
  | (HookHandlerCommon & {
      type: "mcp_tool"
      server: string
      tool: string
      input?: Record<string, unknown>
    })
  | (HookHandlerCommon & {
      type: "prompt" | "agent"
      prompt: string
      model?: string
    })
  | (HookHandlerCommon & {
      /**
       * Run an installed plugin's in-process hook handler.
       *
       * Two independent gates gate this: writing it here is the USER's
       * authorization, and the plugin's own `hooks:chat-intercept` capability
       * is the PLUGIN's — the latter only required when bound to an event that
       * can deny a turn. Fails OPEN on every other failure (absent plugin,
       * disabled plugin, missing hook, timeout).
       *
       * Sidecar rail only: it round-trips through the renderer
       * (`sidecar/dispatch/plugin-hook-exec.mjs`), which the Rust host and the
       * CLI's fallback runner cannot do.
       */
      type: "plugin"
      pluginId: string
      /** The plugin hook name, e.g. `"onPreToolUse"`. */
      hookId: string
    })

/** Where a hook group came from; it decides the group's failure policy. */
export type HookSource = "managed" | "user" | "project" | "local" | "plugin" | "builtin"

export interface HookGroup {
  /** Tool-name regex, pipe-list, or `"*"`. Omitted = match all. */
  matcher?: string
  /**
   * Agent selector, orthogonal to {@link matcher}: same syntax, tested against
   * the event's `agent_kind` and `agent_ref`. Omitted = match every agent.
   *
   * A cognia extension to the settings.json vocabulary. Real Claude Code reads
   * the same file and ignores the unknown key, so a group narrowed here runs
   * UNCONDITIONALLY there — the settings UI states this explicitly.
   */
  agents?: string
  /**
   * Tool-kind selector, orthogonal to {@link matcher}: same syntax, tested
   * against the event's `tool_kind` (`hooks/tool-kinds.json`), so one group
   * covers every agent's name for a shell or an edit. Omitted = every call.
   * A cognia extension Claude Code ignores, like {@link agents}.
   */
  toolKinds?: string
  hooks: HookHandler[]
  /**
   * Set by the runner when it combines the scopes, never by hand: a value in
   * a settings file is replaced, so a file cannot raise its own authority.
   */
  source?: HookSource
  /** The file or plugin the group came from, set beside {@link source}. */
  origin?: string
}

/** Shape of the `hooks` block in `settings.json`. */
export type HooksConfig = Partial<Record<HookEvent, HookGroup[]>>
