/**
 * How a runtime hands its settings.json tool hooks (`PreToolUse`,
 * `PostToolUse`, `PostToolUseFailure`) to the layers that gate and run tools.
 *
 * The permission gate (`policy`) and the tool wrappers (`tools`, `mcp`) may
 * not import the hooks layer (ADR-0197 layer map), so the layer that owns the
 * hooks builds them and passes this interface down: the AI SDK runtime for its
 * own turns, and the host for the tool host that runs Cognia's tools for an
 * external agent. The Claude Agent SDK runs the same hooks itself, through the
 * callbacks `buildAgentHooks` registers.
 */

import { appendHookFeedback } from "@cognia/hooks-kernel"

/** What the `PreToolUse` hooks decided about one call. */
export interface PreToolHookVerdict {
  /** A hook denied the call; the reason is what the model reads. */
  deny?: string
  /**
   * A decision short of deny. `allow` skips the approval prompt the call would
   * otherwise get, `ask` forces one; neither lifts a mandatory denial (a
   * ruleset deny, plan mode, the sandbox or credential-path rules). Absent
   * when no hook decided — rewriting the input alone is not an approval — and
   * for `defer`, which this rail has no caller to hand the decision to.
   */
  permission?: "allow" | "ask"
  /** The input a hook rewrote the call to. */
  updatedInput?: unknown
  /** Context a hook added; the model reads it with the tool's result. */
  additionalContext?: string
}

/** What the `PostToolUse` / `PostToolUseFailure` hooks made of one result. */
export interface PostToolHookResult {
  /** Replaces what the model reads as the tool's output. */
  updatedOutput?: unknown
  /**
   * What the model reads after the output: a hook's block reason (on this
   * event a block is feedback, the tool already ran) and any added context.
   */
  feedback?: string
}

export interface ToolLifecycleHooks {
  /** Whether any group is configured for one of the tool events. */
  has(event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure"): boolean
  preToolUse(
    call: { toolName: string; input: unknown },
    signal?: AbortSignal
  ): Promise<PreToolHookVerdict>
  postToolUse(
    call: {
      toolName: string
      toolUseId?: string
      input: unknown
      output: unknown
      isError: boolean
    },
    signal?: AbortSignal
  ): Promise<PostToolHookResult>
}

/**
 * `PreToolUse` context waiting for its call's result. Keyed by the input
 * object the gate resolved with — the object the tool wrapper runs and then
 * reviews — because the gate has no tool-call id. A primitive input carries
 * none (no tool takes one).
 */
const preToolContext = new WeakMap<object, string>()

/** Hold `context` for the call that runs with `input`. */
export function attachPreToolContext(input: unknown, context: string): void {
  if (input !== null && typeof input === "object") preToolContext.set(input, context)
}

/** The `PreToolUse` context held for the call that ran with `input`, consumed. */
export function takePreToolContext(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined
  const context = preToolContext.get(input)
  if (context !== undefined) preToolContext.delete(input)
  return context
}

/**
 * Builds the settings hooks for one tool-host lease from the hooks the Host
 * put on its send options, or `null` when none of the tool events has a group.
 * Supplied by the host layer, which owns the hooks.
 */
export type ToolHostSettingsHooksFactory = (lease: {
  hooks: unknown
  /** The chat that owns the lease: what a hook reads as `session_id`. */
  sessionId: string
  cwd?: string
  sendOptions: {
    cwd?: unknown
    additionalDirectories?: unknown
    permissionMode?: unknown
    pluginTools?: unknown
    mcpDeclaredBy?: Record<string, string>
    agentRef?: string
    allowedHttpHookUrls?: string[]
  }
  /** One-way canonical audit on the lease that owns this tool call. */
  emitAudit?: (audit: Record<string, unknown>) => void
}) => ToolLifecycleHooks | null

/** How a tool's result is reviewed before the model reads it (`tools/adapters/ai-sdk.ts`). */
export type ToolOutputReviewFn = (
  namespacedName: string,
  toolCallId: string | undefined,
  output: unknown,
  isError: boolean,
  input?: unknown
) => Promise<unknown>

/**
 * What a tool call's result goes through before the model reads it: the
 * plugin SDK's review round-trip (`tool_result_review`, when the session
 * enabled it), then the settings.json `PostToolUse` / `PostToolUseFailure`
 * hooks, then the context a `PreToolUse` hook held for the call. Applied at
 * the tool EXECUTE layer, so the model sees the reviewed output in the same
 * step — the place Claude Code puts a post-tool hook's feedback.
 *
 * `undefined` when neither the plugin review nor any tool hook applies (the
 * wrappers then pass outputs through untouched).
 */
export function composeToolOutputReview(
  pluginReview: ToolOutputReviewFn | undefined,
  hooks: Pick<ToolLifecycleHooks, "has" | "postToolUse"> | null,
  log?: (level: "warn", message: string) => void
): ToolOutputReviewFn | undefined {
  const postHooks = Boolean(hooks && (hooks.has("PostToolUse") || hooks.has("PostToolUseFailure")))
  const preContext = Boolean(hooks?.has("PreToolUse"))
  if (!pluginReview && !postHooks && !preContext) return undefined

  return async (namespaced, toolCallId, output, isError, input) => {
    let current = output
    if (pluginReview) {
      try {
        const reviewed = await pluginReview(namespaced, toolCallId, current, isError, input)
        if (reviewed !== undefined && reviewed !== null) current = reviewed
      } catch {
        // Fail-open, as the review always was: a broken reviewer keeps the
        // output, and the hooks below still see it.
      }
    }
    const feedback: string[] = []
    const held = takePreToolContext(input)
    if (held) feedback.push(held)
    if (postHooks && hooks) {
      try {
        const post = await hooks.postToolUse({
          toolName: namespaced,
          ...(toolCallId ? { toolUseId: toolCallId } : {}),
          input,
          output: current,
          isError,
        })
        if (post.updatedOutput !== undefined) current = post.updatedOutput
        if (post.feedback) feedback.push(post.feedback)
      } catch (error) {
        // A post-tool hook only adds to a result; it never costs the model one.
        log?.("warn", `agent-hook PostToolUse failed: ${String(error)}`)
      }
    }
    return feedback.length > 0 ? appendHookFeedback(current, feedback.join("\n\n")) : current
  }
}
