/**
 * Tool approval for realtime voice sessions.
 *
 * Voice cannot reuse the chat approval path wholesale, for two reasons that
 * both bite silently:
 *
 * 1. **"Always allow" would never take effect.** `respondToApproval` derives a
 *    target-scoped rule via `deriveAllowRuleFromApproval`, which returns `null`
 *    for any tool without `command` / `file_path` / `path` — i.e. for most
 *    plugin tools. It then falls back to `toggleAlwaysAllow(name)`, and that
 *    list is consumed by the **sidecar**, which the realtime path never talks
 *    to. So the grant would be recorded and then ignored, forever. This module
 *    resolves permissions itself and writes a rule the realtime path reads back.
 *
 * 2. **The baked-in default is the wrong default here.** `DEFAULT_RULESET` is
 *    `{"*": "allow"}` because the sidecar has its own coarse allow/deny layer
 *    on top. Voice has neither that layer nor a visible tool stream — the user
 *    is talking, not watching. Inheriting "allow" would run plugin tools with
 *    no trace the user could notice. So only an **explicit** rule (layer > 0)
 *    can auto-allow; an unconfigured tool asks.
 *
 * Everything else is deliberately shared with the desktop skill consent path
 * (`lib/skills/built-in/desktop-hitl.ts`): the same chat approval card, the
 * same TTL registry, the same "prefixed requestIds are resolved in-renderer and
 * never forwarded to `approveTool`" contract.
 */

import type { AppSettings } from "@cognia/agent-config-types"

type PermissionMode = NonNullable<AppSettings["permissionMode"]>
import {
  awaitApproval,
  DEFAULT_APPROVAL_TTL_MS,
  grantSessionBypass,
  hasSessionBypass,
  resolveApproval,
} from "@/lib/ai/agent/execution/hitl/approval-registry"
import { deriveAllowRuleFromApproval } from "@/lib/ai/agent/execution/permissions/approval-rule"
import {
  denialRuleset,
  isSessionSaturated,
} from "@/lib/ai/agent/execution/permissions/session-denials"
import {
  resolveBashPermission,
  resolvePermissionDetailed,
  type ResolvedPermission,
  type Ruleset,
} from "@cognia/plugin-contract/lib/claude/permissions/ruleset"
import { setToolRule } from "@/lib/ai/agent/execution/permissions/ruleset-edit"
import { findDeclaredModuleTool } from "@/lib/modules/tool-declarations"

/**
 * Marks a requestId as belonging to a realtime voice session. `respondToApproval`
 * branches on this and resolves locally — there is no sidecar-side waiter, so
 * forwarding one of these to `approveTool` would hang the dialog.
 */
export const REALTIME_TOOL_APPROVAL_PREFIX = "realtime-tool:"

export function isRealtimeToolApprovalRequestId(requestId: string): boolean {
  return requestId.startsWith(REALTIME_TOOL_APPROVAL_PREFIX)
}

const BASH_TOOL_NAMES = new Set(["Bash", "bash", "mcp__cognia-tools__bash"])
const TARGET_ARG_KEYS = [
  "file_path",
  "path",
  "filepath",
  "target_path",
  "command",
  "url",
  "uri",
] as const

/** The permission inputs, read from session state, tool manifest metadata, and `AppSettings`. */
export interface RealtimeToolPolicy {
  toolRules?: Ruleset
  alwaysAllowTools?: readonly string[]
  /** Session or app permission mode (`plan`, `dontAsk`, `bypassPermissions`, etc.) (AV10). */
  permissionMode?: PermissionMode | null
  /** Workspace root used to detect external-path escalations (AV10). */
  cwd?: string
  /** Declared tool access/effect (`read` | `write` | `network` | `exec` | `outbound`) (AV10). */
  toolAccess?: Readonly<Record<string, string>>
  /** Parameter names whose values are filesystem targets for glob matching (AV10). */
  toolPathParams?: Readonly<Record<string, readonly string[]>>
  /** Tools that must prompt on every call and never accept standing grants (AV11). */
  requiresPerCallTools?: ReadonlySet<string>
}

export type RealtimeToolVerdict = "allow" | "ask" | "deny"

interface PolicyEvaluation {
  verdict: RealtimeToolVerdict
  reason?: "rule" | "always-allowed" | "denied-by-rule"
  perCall: boolean
  explicitAsk: boolean
}

function isRealtimeToolPerCall(toolName: string, policy: RealtimeToolPolicy): boolean {
  if (policy.requiresPerCallTools?.has(toolName)) return true
  return findDeclaredModuleTool(toolName)?.declaration.consent === "per-call"
}

function resolveToolAccess(toolName: string, policy: RealtimeToolPolicy): string | undefined {
  return policy.toolAccess?.[toolName] ?? findDeclaredModuleTool(toolName)?.declaration.effect
}

function extractTargets(
  toolName: string,
  args: Record<string, unknown> | undefined,
  policy: RealtimeToolPolicy
): { targets: string[]; derivedTool?: string; derivedPattern?: string } {
  if (!args || typeof args !== "object") return { targets: [] }
  const found = new Set<string>()

  const declaredPathParams = policy.toolPathParams?.[toolName]
  if (declaredPathParams) {
    for (const key of declaredPathParams) {
      const value = args[key]
      if (typeof value === "string" && value.trim()) {
        found.add(value.trim())
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string" && item.trim()) found.add(item.trim())
        }
      }
    }
  }

  for (const key of TARGET_ARG_KEYS) {
    const value = args[key]
    if (typeof value === "string" && value.trim()) {
      found.add(value.trim())
    }
  }

  const derived = deriveAllowRuleFromApproval(toolName, args)
  if (derived?.pattern) found.add(derived.pattern)

  return {
    targets: [...found],
    derivedTool: derived?.tool,
    derivedPattern: derived?.pattern,
  }
}

function evaluateRealtimeToolPolicy(
  toolName: string,
  policy: RealtimeToolPolicy,
  args?: Record<string, unknown>,
  sessionId?: string
): PolicyEvaluation {
  const perCall = isRealtimeToolPerCall(toolName, policy)
  const rulesets: Ruleset[] = []
  if (policy.toolRules) rulesets.push(policy.toolRules)
  const rememberedDenials = sessionId ? denialRuleset(sessionId) : undefined
  if (rememberedDenials) rulesets.push(rememberedDenials)
  const saturated = sessionId ? isSessionSaturated(sessionId) : false

  const resolveOpts = policy.cwd ? { cwd: policy.cwd } : undefined
  const { targets, derivedTool, derivedPattern } = extractTargets(toolName, args, policy)

  const evaluations: ResolvedPermission[] = []
  if (targets.length === 0) {
    evaluations.push(resolvePermissionDetailed(toolName, undefined, rulesets, resolveOpts))
  } else {
    for (const target of targets) {
      evaluations.push(resolvePermissionDetailed(toolName, target, rulesets, resolveOpts))
    }
  }
  if (derivedTool && derivedTool !== toolName && derivedPattern) {
    evaluations.push(resolvePermissionDetailed(derivedTool, derivedPattern, rulesets, resolveOpts))
  }

  let bashExplicitAsk = false
  let bashExplicitAllow = false
  const rawCommand = typeof args?.command === "string" ? args.command.trim() : ""
  if (rawCommand && (BASH_TOOL_NAMES.has(toolName) || rulesets.some((rs) => rs.Bash != null))) {
    const bashResult = resolveBashPermission(rawCommand, rulesets, resolveOpts)
    if (bashResult.verdict === "deny") {
      return { verdict: "deny", reason: "denied-by-rule", perCall, explicitAsk: false }
    }
    bashExplicitAsk = bashResult.verdict === "ask" && bashResult.explicit
    bashExplicitAllow = bashResult.verdict === "allow" && bashResult.explicit
  }

  // 1. Explicit ruleset or session-denial `deny` ALWAYS wins over any standing
  //    allow, session bypass, or permission mode (AV10).
  if (evaluations.some((r) => r.verdict === "deny")) {
    return { verdict: "deny", reason: "denied-by-rule", perCall, explicitAsk: false }
  }

  // 2. Plan mode restricts voice tools to explicitly read-only tools (AV10).
  if (policy.permissionMode === "plan") {
    const access = resolveToolAccess(toolName, policy)
    if (access !== "read") {
      return { verdict: "deny", reason: "denied-by-rule", perCall, explicitAsk: false }
    }
  }

  // 3. Per-call tools never honour standing grants, ruleset allows, bypass
  //    modes, or session bypasses (AV11). Under `dontAsk`, they fail closed.
  if (perCall) {
    if (policy.permissionMode === "dontAsk") {
      return { verdict: "deny", reason: "denied-by-rule", perCall, explicitAsk: false }
    }
    return { verdict: "ask", perCall, explicitAsk: true }
  }

  // `DEFAULT_RULESET` returns `ask` at layer 0 ONLY for secret `.env` files or
  // external paths outside `cwd`; any `ask` verdict here is either a safety
  // escalation or an explicit user `ask` rule and must not be bypassed by a
  // coarse `alwaysAllowTools` entry or session bypass.
  const explicitAsk = bashExplicitAsk || evaluations.some((r) => r.verdict === "ask")

  // 4. Saturated denial memory fails closed: strip auto-approvals.
  if (saturated) {
    return {
      verdict: policy.permissionMode === "dontAsk" ? "deny" : "ask",
      reason: policy.permissionMode === "dontAsk" ? "denied-by-rule" : undefined,
      perCall,
      explicitAsk: true,
    }
  }

  if (!explicitAsk) {
    if (policy.permissionMode === "bypassPermissions") {
      return { verdict: "allow", reason: "rule", perCall, explicitAsk: false }
    }
    const allExplicitAllow =
      evaluations.length > 0 && evaluations.every((r) => r.verdict === "allow" && r.layer > 0)
    if (allExplicitAllow || bashExplicitAllow) {
      return { verdict: "allow", reason: "rule", perCall, explicitAsk: false }
    }
    if (policy.alwaysAllowTools?.includes(toolName)) {
      return { verdict: "allow", reason: "always-allowed", perCall, explicitAsk: false }
    }
  }

  if (policy.permissionMode === "dontAsk") {
    return { verdict: "deny", reason: "denied-by-rule", perCall, explicitAsk }
  }

  return { verdict: "ask", perCall, explicitAsk }
}

/**
 * Resolve what should happen to a tool call before any UI is shown.
 *
 * Unlike the sidecar resolver, a permissive verdict that came only from the
 * baked-in defaults is escalated to `ask`. Explicit denies (including
 * target-scoped denies), session `permissionMode`, and per-call metadata are
 * evaluated before any standing allow shortcut (AV10, AV11).
 */
export function resolveRealtimeToolVerdict(
  toolName: string,
  policy: RealtimeToolPolicy,
  args?: Record<string, unknown>,
  sessionId?: string
): RealtimeToolVerdict {
  return evaluateRealtimeToolPolicy(toolName, policy, args, sessionId).verdict
}

/**
 * Whether this call would actually put a dialog in front of the user.
 *
 * The tool runtime uses this to decide whether to suspend audio at all: muting
 * the microphone around a tool that auto-allows would cut the user off for no
 * visible reason.
 */
export function realtimeToolWillPrompt(
  sessionId: string,
  toolName: string,
  policy: RealtimeToolPolicy,
  args?: Record<string, unknown>
): boolean {
  const evaluation = evaluateRealtimeToolPolicy(toolName, policy, args, sessionId)
  if (evaluation.verdict !== "ask") return false
  if (evaluation.perCall || evaluation.explicitAsk) return true
  return !hasSessionBypass(sessionId, toolName)
}

export interface RealtimeToolApprovalRequest {
  sessionId: string
  /** The provider's `callId`, so the card maps to one function call. */
  callId: string
  toolName: string
  args: Record<string, unknown>
  policy: RealtimeToolPolicy
  /** Defaults to the registry's 10-minute auto-deny. */
  ttlMs?: number
  /** Aborts pending approval registration/wait immediately on disconnect or hangup (AV09). */
  signal?: AbortSignal
}

const PRE_CANCELLED_TTL_MS = 60_000
const preCancelledRequests = new Map<string, number>()

function preCancelKey(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`
}

function markPreCancelled(sessionId: string, requestId: string): void {
  const now = Date.now()
  for (const [k, expiresAt] of preCancelledRequests) {
    if (expiresAt <= now) preCancelledRequests.delete(k)
  }
  preCancelledRequests.set(preCancelKey(sessionId, requestId), now + PRE_CANCELLED_TTL_MS)
}

function consumePreCancelled(sessionId: string, requestId: string): boolean {
  const k = preCancelKey(sessionId, requestId)
  const expiresAt = preCancelledRequests.get(k)
  if (expiresAt === undefined) return false
  preCancelledRequests.delete(k)
  return expiresAt > Date.now()
}

/** Test seam — drops pre-cancelled request tombstones. */
export function __resetRealtimeApprovalStateForTesting(): void {
  preCancelledRequests.clear()
}

/** Cancel a pending card immediately when its voice session is no longer valid. */
export function cancelRealtimeToolApproval(sessionId: string, callId: string): void {
  const requestId = `${REALTIME_TOOL_APPROVAL_PREFIX}${callId}`
  const resolved = resolveApproval(sessionId, requestId, {
    decision: "deny",
    message: "voice session ended",
  })
  // If the approval has not registered yet (e.g. dynamic chat-store import is
  // still resolving), record a tombstone so registration aborts before pushing
  // an orphan card or locking the microphone (AV09).
  if (!resolved) {
    markPreCancelled(sessionId, requestId)
  }
  void import("@/stores/chat/chat-store").then(({ useChatStore }) => {
    try {
      useChatStore.getState().clearApproval(requestId, sessionId)
    } catch {
      // The chat session may already have been removed.
    }
  })
}

export type RealtimeApprovalReason =
  "rule" | "always-allowed" | "session-bypass" | "user" | "expired" | "denied-by-rule" | "cancelled"

export interface RealtimeToolApprovalOutcome {
  approved: boolean
  reason: RealtimeApprovalReason
}

/**
 * Decide whether a realtime tool call may run, asking the user when the policy
 * does not already settle it. Resolves on the button press, abort/cancel, or
 * the TTL auto-deny.
 */
export async function requestRealtimeToolApproval(
  request: RealtimeToolApprovalRequest
): Promise<RealtimeToolApprovalOutcome> {
  const evaluation = evaluateRealtimeToolPolicy(
    request.toolName,
    request.policy,
    request.args,
    request.sessionId
  )
  if (evaluation.verdict === "deny") {
    return { approved: false, reason: "denied-by-rule" }
  }
  if (evaluation.verdict === "allow") {
    return {
      approved: true,
      reason: evaluation.reason === "always-allowed" ? "always-allowed" : "rule",
    }
  }

  // "Allow for this session", chosen on an earlier call in the same session.
  // Never bypasses per-call tools or explicit target ask rules (AV10, AV11).
  if (
    !evaluation.perCall &&
    !evaluation.explicitAsk &&
    hasSessionBypass(request.sessionId, request.toolName)
  ) {
    return { approved: true, reason: "session-bypass" }
  }

  const requestId = `${REALTIME_TOOL_APPROVAL_PREFIX}${request.callId}`
  if (request.signal?.aborted || consumePreCancelled(request.sessionId, requestId)) {
    return { approved: false, reason: "cancelled" }
  }

  // Lazy store import so node-env callers and pure resolution paths never pay
  // for zustand (precedent: desktop-hitl.ts).
  const { useChatStore } = await import("@/stores/chat/chat-store")
  // Re-check after awaiting the dynamic import so a cancel/abort that raced
  // ahead of registration never pushes a zombie card or locks the mic (AV09).
  if (request.signal?.aborted || consumePreCancelled(request.sessionId, requestId)) {
    return { approved: false, reason: "cancelled" }
  }

  const storeState = useChatStore.getState()
  // Preserve the chat slice's real status (`idle` for a voice-only call) so
  // clearing this approval does not flip an idle text chat to `streaming` (AV08).
  const priorStatus =
    storeState.sessions?.[request.sessionId]?.status ??
    (storeState.activeSessionId === request.sessionId ? storeState.status : "idle")
  const restoreStatus = priorStatus === "awaiting_approval" ? "idle" : (priorStatus ?? "idle")

  storeState.pushApproval(
    {
      sessionId: request.sessionId,
      requestId,
      toolUseID: requestId,
      toolName: request.toolName,
      input: request.args,
      displayName: request.toolName,
      description: `Voice session requests permission to run ${request.toolName}.`,
      ...(evaluation.perCall
        ? { requiresPerCallApproval: true, suppressAlwaysAllowRule: true }
        : {}),
    },
    { restoreStatus }
  )

  let decision: Awaited<ReturnType<typeof awaitApproval>>
  try {
    decision = await awaitApproval(request.sessionId, requestId, {
      ttlMs: request.ttlMs ?? DEFAULT_APPROVAL_TTL_MS,
      signal: request.signal,
    })
  } finally {
    // Drop the card whatever happened — a timeout or abort would otherwise
    // leave a clickable dialog wired to a promise nobody is holding.
    try {
      useChatStore.getState().clearApproval(requestId, request.sessionId)
    } catch {
      // Session closed mid-flight; there is no card left to clear.
    }
  }

  if (decision.decision === "allow") return { approved: true, reason: "user" }
  if (decision.message === "approval timed out") {
    return { approved: false, reason: "expired" }
  }
  if (
    request.signal?.aborted ||
    decision.message === "approval owner ended" ||
    decision.message === "voice session ended"
  ) {
    return { approved: false, reason: "cancelled" }
  }
  return { approved: false, reason: "user" }
}

/**
 * Persist an "always allow" chosen from a voice approval card.
 *
 * Writes an explicit `toolRules` entry rather than appending to
 * `alwaysAllowTools`: the rule is read by both the sidecar resolver and
 * {@link resolveRealtimeToolVerdict}, whereas the bare list is only honoured by
 * the sidecar and would leave the voice path still asking every time. Per-call
 * tools refuse standing grants (AV11), and tools carrying a target scope their
 * grant to that target rather than `*`.
 */
export function grantRealtimeToolAlwaysAllow(
  sessionId: string,
  toolName: string,
  currentRules: Ruleset | undefined,
  options?: { input?: Record<string, unknown>; requiresPerCall?: boolean }
): Ruleset {
  if (
    options?.requiresPerCall ||
    findDeclaredModuleTool(toolName)?.declaration.consent === "per-call"
  ) {
    return currentRules ? { ...currentRules } : {}
  }
  const derived = options?.input ? deriveAllowRuleFromApproval(toolName, options.input) : null
  if (derived) {
    return setToolRule(currentRules, derived.tool, derived.pattern, "allow")
  }
  grantSessionBypass(sessionId, toolName)
  return setToolRule(currentRules, toolName, "*", "allow")
}
