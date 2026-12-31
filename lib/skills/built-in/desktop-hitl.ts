/**
 * Desktop consent surface for built-in skill writes (W2 dual-channel HITL).
 *
 * IM sessions get the A2UI confirm card + `skill_invoke` callback binding;
 * desktop chat previously had NOTHING (the dispatcher skipped HITL for
 * non-IM contexts). This module fills that hole by reusing the chat pane's
 * existing tool-approval dialog:
 *
 *   - push a synthetic `PendingApproval` (requestId prefixed
 *     `builtin-skill:`) into `useChatStore` — `ToolApprovalDialog` renders
 *     any unknown tool with its generic JSON preview, no UI changes needed;
 *   - suspend on the IM-agnostic `approval-registry` (`awaitApproval`,
 *     10-minute TTL auto-deny) — the sidecar is already awaiting the
 *     `plugin_tool_exec` response, so blocking here suspends the turn
 *     naturally;
 *   - `use-agent-chat.respondToApproval` resolves prefixed requestIds
 *     locally via `resolveApproval` and NEVER forwards them to the sidecar's
 *     `approveTool` (there is no sidecar-side permission waiting).
 */

import type { BuiltInSkill } from "./types"
import {
  awaitApproval,
  DEFAULT_APPROVAL_TTL_MS,
  grantSessionBypass,
  hasSessionBypass,
} from "@/lib/ai/agent/execution/hitl/approval-registry"

export const BUILTIN_SKILL_APPROVAL_PREFIX = "builtin-skill:"

export function isBuiltInSkillApprovalRequestId(requestId: string): boolean {
  return requestId.startsWith(BUILTIN_SKILL_APPROVAL_PREFIX)
}

export interface DesktopSkillApprovalInput {
  sessionId: string
  skill: Pick<BuiltInSkill, "id" | "family" | "mcpToolName" | "label" | "mutation">
  args: unknown
  /** A person confirms this very call: no remembered grant counts, and none is offered. */
  eachTime?: boolean
  signal?: AbortSignal
}

export interface DesktopSkillApprovalOutcome {
  approved: boolean
  reason: "user" | "expired" | "session_bypass"
}

/** Families whose writes must be approved one at a time. */
const PER_CALL_APPROVAL_FAMILIES: ReadonlySet<string> = new Set(["schedule"])

export function isSessionGrantWithheld(skill: Pick<BuiltInSkill, "family" | "mutation">): boolean {
  return skill.mutation !== "read" && PER_CALL_APPROVAL_FAMILIES.has(skill.family)
}

/**
 * Ask the desktop user to approve a built-in skill write. Resolves on the
 * dialog button press or the TTL auto-deny. "Allow for session" is honored
 * through the registry's session-bypass map keyed by the skill's tool name.
 */
export async function requestDesktopSkillApproval(
  input: DesktopSkillApprovalInput
): Promise<DesktopSkillApprovalOutcome> {
  if (input.signal?.aborted) return { approved: false, reason: "user" }
  const eachTime = input.eachTime === true || isSessionGrantWithheld(input.skill)
  if (!eachTime && hasSessionBypass(input.sessionId, input.skill.mcpToolName)) {
    return { approved: true, reason: "session_bypass" }
  }

  const requestId = `${BUILTIN_SKILL_APPROVAL_PREFIX}${input.skill.id}:${crypto.randomUUID()}`

  // Lazy store import (precedent: agent-tool-dispatch → ask-user-store) so pure
  // logic paths / node-env tests never pay for the zustand store unless the
  // dialog is actually needed.
  const { useChatStore } = await import("@/stores/chat/chat-store")
  if (input.signal?.aborted) return { approved: false, reason: "user" }
  useChatStore.getState().pushApproval({
    sessionId: input.sessionId,
    requestId,
    toolUseID: requestId,
    toolName: input.skill.mcpToolName,
    input: (input.args ?? {}) as Record<string, unknown>,
    displayName: input.skill.label.en,
    description: `Built-in skill ${input.skill.id} (${input.skill.mutation}) requests confirmation.`,
    // A schedule write outlives the conversation: each one runs unattended
    // later, so each one is shown. "Allow for session" would also approve
    // writes nobody looked at, which the scheduler's confirmation rule
    // (`humanConfirmed`) deliberately does not count.
    ...(eachTime ? { suppressAlwaysAllowRule: true } : {}),
  })

  const decision = await awaitApproval(input.sessionId, requestId, {
    signal: input.signal,
    ttlMs: DEFAULT_APPROVAL_TTL_MS,
  })

  // Whatever the outcome, drop the card — expiry would otherwise leave a
  // zombie dialog the user can still click.
  try {
    useChatStore.getState().clearApproval(requestId, input.sessionId)
  } catch {
    // Store teardown mid-flight (session closed) — nothing to clear.
  }

  if (decision.decision === "allow") {
    return { approved: true, reason: "user" }
  }
  return {
    approved: false,
    reason: decision.message === "approval timed out" ? "expired" : "user",
  }
}

/** "Allow for session": remember the grant, then approve. */
export function grantDesktopSkillSessionBypass(sessionId: string, mcpToolName: string): void {
  grantSessionBypass(sessionId, mcpToolName)
}
