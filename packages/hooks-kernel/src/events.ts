/**
 * Hook lifecycle event catalog and matcher target resolution.
 *
 * Lists all supported hook events and maps each event to the input payload
 * field evaluated against a hook group's matcher selector.
 */

import type { HookHandler, HookInput } from "./types"

/**
 * Every lifecycle event a settings file may configure: the Claude Agent SDK's
 * set, which the app's catalog and the Rust `HookEvent` enum mirror
 * (`lib/ai/agent/execution/hooks/kernel-types.test.ts` pins the catalog).
 */
export const KNOWN_HOOK_EVENTS: readonly string[] = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "Setup",
  "SubagentStart",
  "SubagentStop",
  "SessionStart",
  "SessionEnd",
  "Notification",
  "PreCompact",
  "PostCompact",
  "TaskCreated",
  "TaskCompleted",
  "PermissionRequest",
  "PermissionDenied",
  "WorktreeCreate",
  "WorktreeRemove",
  "FileChanged",
  "DirectoryAdded",
  "CwdChanged",
  "InstructionsLoaded",
  "ConfigChange",
  "Elicitation",
  "ElicitationResult",
  "PostToolBatch",
  "PostToolUseFailure",
  "StopFailure",
  "TeammateIdle",
  "UserPromptExpansion",
  "MessageDisplay",
  "PreModelSwitch",
  "PostModelSwitch",
  "Interrupt",
  "PreSkillShellCommand",
]

/**
 * Which field of a hook's input the `matcher` is tested against.
 *
 * Tool events match on the tool name; the rest each have their own natural
 * discriminator (a session's `source`, a compaction's `trigger`, a changed
 * file's path). An event absent from this map matches unconditionally —
 * correct for events with nothing to discriminate on, like `Stop`.
 */
export const HOOK_MATCH_FIELDS: Readonly<Record<string, string>> = {
  PreToolUse: "tool_name",
  PostToolUse: "tool_name",
  PostToolUseFailure: "tool_name",
  PermissionRequest: "tool_name",
  PermissionDenied: "tool_name",
  Notification: "notification_type",
  UserPromptExpansion: "command",
  SessionStart: "source",
  SessionEnd: "reason",
  Setup: "trigger",
  StopFailure: "error",
  PreCompact: "trigger",
  PostCompact: "trigger",
  SubagentStart: "agent_type",
  SubagentStop: "agent_type",
  FileChanged: "file_path",
  DirectoryAdded: "source",
  ConfigChange: "source",
  InstructionsLoaded: "load_reason",
  Elicitation: "mcp_server_name",
  ElicitationResult: "mcp_server_name",
  // A skill's injected shell command: the tool that would run it, `Bash` or
  // `PowerShell` (Claude Code 2.1.332+, hooks reference "PreSkillShellCommand").
  PreSkillShellCommand: "tool_name",
}

export const HOOK_EVENTS_WITHOUT_MATCHERS: ReadonlySet<string> = new Set([
  "UserPromptSubmit",
  "PostToolBatch",
  "Stop",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "WorktreeCreate",
  "WorktreeRemove",
  "MessageDisplay",
  "CwdChanged",
  // These two are filtered by the SDK at registration, because only it knows
  // canonical provider/model aliases and the unknown-model fallback rule.
  "PreModelSwitch",
  "PostModelSwitch",
  // The SDK documents no matcher for an interrupt and ignores its output; a
  // configured matcher is not a filter, so every group runs.
  "Interrupt",
])

/**
 * The value a hook group's `matcher` is compared against for this event.
 *
 * Returns `null` when the event does not support matchers. Claude Code ignores
 * a configured matcher for those events and always runs the group.
 */
export function hookMatchTarget(eventName: string, input?: HookInput): string | null {
  if (HOOK_EVENTS_WITHOUT_MATCHERS.has(eventName)) return null
  const field = HOOK_MATCH_FIELDS[eventName]
  if (!field) return null
  const value = input?.[field]
  return typeof value === "string" ? value : ""
}

/**
 * Events whose matcher target is a path or free text rather than a tool name:
 * their exact-set matchers split on `|` only, so commas and dashes stay
 * regex-significant (`hooks/matcher-conformance.json` `narrowCases`).
 */
const NARROW_EXACT_SET_EVENTS: ReadonlySet<string> = new Set(["FileChanged", "StopFailure"])

export function usesNarrowExactSet(eventName: string): boolean {
  return NARROW_EXACT_SET_EVENTS.has(eventName)
}

/**
 * A model switch waits on its hooks, so they get a longer default and a
 * timeout keeps the old model rather than switching blind.
 */
const PRE_MODEL_SWITCH_DEFAULT_TIMEOUT_SECS = 30
export const MODEL_SWITCH_TIMEOUT_REASON = "Model switch hook timed out"

/** The handler as this event runs it: event-specific defaults filled in. */
export function handlerForEvent(eventName: string, handler: HookHandler): HookHandler {
  if (eventName === "PreModelSwitch" && handler.timeout === undefined) {
    return { ...handler, timeout: PRE_MODEL_SWITCH_DEFAULT_TIMEOUT_SECS }
  }
  return handler
}

/** Whether a timeout on this event blocks regardless of the entry's policy. */
export function timeoutBlocksEvent(eventName: string): string | undefined {
  return eventName === "PreModelSwitch" ? MODEL_SWITCH_TIMEOUT_REASON : undefined
}

const ON_FAILURE_IGNORED_EVENTS: ReadonlySet<string> = new Set([
  "Stop",
  "SubagentStop",
  "TaskCompleted",
  "TeammateIdle",
])

const MCP_TOOL_ON_FAILURE_IGNORED_EVENTS: ReadonlySet<string> = new Set([
  ...ON_FAILURE_IGNORED_EVENTS,
  "Setup",
  "SessionStart",
])

/**
 * Whether `onFailure: "block"` can promote a failure on `eventName` for
 * `handlerType` (matches Claude Code settings.json contract).
 */
export function onFailureBlocksEvent(eventName: string, handlerType?: string): boolean {
  if (!eventName) return true
  if (handlerType === "mcp_tool") return !MCP_TOOL_ON_FAILURE_IGNORED_EVENTS.has(eventName)
  return !ON_FAILURE_IGNORED_EVENTS.has(eventName)
}
