/**
 * Runtime records every hook runner reads (ADR-0040, 2026-11-24 amendment).
 *
 * The authored `settings.json` shape is typed once, in
 * `@cognia/plugin-contract/lib/claude/hooks`. A settings file is untrusted JSON
 * by the time a runner sees it, so these records are deliberately open: the
 * kernel validates each field it reads instead of trusting the declared type.
 * `lib/ai/agent/execution/hooks/kernel-types.test.ts` pins the authored types as
 * assignable to these.
 */

/** A hook event's input as the runner received it. */
export interface HookInput extends Record<string, unknown> {
  tool_name?: string
  tool_input?: unknown
  agent_id?: string
  agent_type?: string
  hook_origin?: string
  hook_recursion_depth?: unknown
}

export interface HookSpecificOutput extends Record<string, unknown> {
  hookEventName?: string
  decision?: { behavior?: string; message?: string; [key: string]: unknown }
  permissionDecision?: string
  permissionDecisionReason?: string
  additionalContext?: string
  updatedInput?: unknown
  updatedToolOutput?: unknown
  updatedMCPToolOutput?: unknown
  classifierContext?: unknown
}

/** A hook's own structured output, as Claude Code documents it. */
export interface HookOutput extends Record<string, unknown> {
  hookSpecificOutput?: HookSpecificOutput
  decision?: string
  reason?: string
  continue?: unknown
}

/**
 * Why a handler did not reach a decision. Each kind reads differently in the
 * warning and, under a fail-closed policy, in the block reason.
 */
export type HookFailureKind =
  | "timeout"
  | "spawn"
  | "exit"
  | "crash"
  | "aborted"
  | "http-status"
  | "network"
  | "invalid"
  | "unavailable"
  | "fenced"

/** What one handler produced. Absent fields mean "no opinion". */
export interface HookOutcome extends HookOutput {
  personalEgressSkipped?: boolean
  warnings?: string[]
  block?: string
  warning?: string
  /** Set alongside `warning` when the handler failed to run to a decision. */
  failure?: HookFailureKind
  additionalContext?: string
  updatedInput?: unknown
  updatedToolOutput?: unknown
  /**
   * A PreToolUse decision short of deny (deny is `block`). Absent means the
   * hook decided nothing: rewriting the input alone is not an approval, and
   * the call goes through the normal permission flow. `defer` ends the turn so
   * a caller can resume it; runtimes without that notion treat it as no
   * decision.
   */
  permissionDecision?: "ask" | "allow" | "defer"
  permissionDecisionReason?: string
  sdkOutput?: HookOutput
  pluginResult?: Record<string, unknown>
  output?: string
}

/** Every handler of one event folded together. */
export interface HookDecision extends HookOutcome {
  warnings: string[]
  classifierContextBound?: boolean
}

/** One handler entry of a group. */
export interface HookHandler extends Record<string, unknown> {
  type?: string
  if?: string
  onFailure?: "continue" | "block"
  command?: string
  async?: boolean
  timeout?: number
  url?: string
  headers?: Record<string, string>
  allowedEnvVars?: string[]
  pluginId?: string
  hookId?: string
  model?: string
  prompt?: string
  server?: string
  tool?: string
  input?: unknown
  /** A user entry asking to fail closed; honoured only in the user scope. */
  failClosed?: boolean
  /** The block reason a managed-failure handler carries (`withManagedFailure`). */
  reason?: string
}

/** Where a group came from (`mergeHookLayers`); it decides failure policy. */
export type HookSource = "managed" | "user" | "project" | "local" | "plugin" | "builtin"

/** One `hooks.<Event>[]` group. */
export interface HookGroup {
  matcher?: string
  agents?: string
  /**
   * Tool-kind selector (matcher syntax, `hooks/tool-kinds.json` kinds),
   * orthogonal to `matcher`: tested against the fire's `tool_kind`, so one
   * group covers every agent's name for a shell or an edit. A Cognia
   * extension Claude Code ignores.
   */
  toolKinds?: string
  hooks?: (HookHandler | null)[]
  /**
   * Where the group came from, set by the merge (`mergeHookLayers`) and never
   * read from a file: it decides the entries' failure policy.
   */
  source?: HookSource
  /** The file or plugin it came from, for diagnostics. */
  origin?: string
}

export type HooksConfig = Record<string, HookGroup[]>

/** Which agent an event came from, as the payload carries it. */
export interface AgentIdentity {
  agent_kind?: string
  agent_ref?: string
}

export type PolicyClass = "managed" | "user"

/**
 * How a handler's failures count. `managed` entries and entries
 * marked `failClosed` block whenever they fail to reach a decision; any other
 * entry blocks only by exiting 2 or answering deny.
 */
export interface HandlerPolicy {
  policyClass: PolicyClass
  failClosed: boolean
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined
}

/** The `message` of a thrown value when it has one, else the value itself. */
export function errorMessage(value: unknown): unknown {
  return asRecord(value)?.message ?? value
}
