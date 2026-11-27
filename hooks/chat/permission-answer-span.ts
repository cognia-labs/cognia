/**
 * Tell a tool call's span how this renderer answered its permission ask, at
 * the moment of the answer (audit F07).
 *
 * The canonical `permission-resolved` record is written only after the reply
 * has made the round trip to the runtime; a denied call's error result can
 * close the tool span first. Every chat answer path — the approval card, a
 * rule or auto-mode answer, a plugin's firewall, the unanswered-ask backstop,
 * a superseded ask — notes its answer here before it dispatches, so the span
 * records the decision and the instant it was made, and tells the backstop's
 * `timeout` apart from a refusal.
 */

import type { ApprovalDecision } from "@cognia/agent-config-types"
import type { ActionReviewAuthority } from "@cognia/agent-config-types/action-review"
import {
  noteToolPermissionAnswered,
  withdrawToolPermissionAnswer,
  type PermissionAnswerToken,
  type ToolPermissionDecision,
} from "@cognia/agent-trace/chat-tool-spans"

/**
 * The span's decision code for an answer: an allow (once or always) is
 * `allow`; a deny is `timeout` when the backstop gave it because nobody
 * answered, `deny` otherwise.
 */
export function toolPermissionDecisionOf(
  decision: ApprovalDecision,
  authority?: ActionReviewAuthority
): Exclude<ToolPermissionDecision, "interrupted"> {
  if (decision !== "deny") return "allow"
  return authority === "timeout" ? "timeout" : "deny"
}

/**
 * Send an answer for `requestId` through `dispatch`, noting it on the tool
 * span first. A dispatch that fails withdraws the note — the runtime never
 * took that answer — and rethrows. The span bookkeeping never throws.
 */
export async function answerPermission<T>(
  answer: {
    sessionId: string
    requestId: string
    decision: ApprovalDecision
    authority?: ActionReviewAuthority
  },
  dispatch: () => Promise<T> | T
): Promise<T> {
  const ids = { sessionId: answer.sessionId, requestId: answer.requestId }
  let token: PermissionAnswerToken | null = null
  try {
    token = noteToolPermissionAnswered({
      ...ids,
      decision: toolPermissionDecisionOf(answer.decision, answer.authority),
    })
  } catch {
    // Trace bookkeeping must never cost the person their answer.
  }
  try {
    return await dispatch()
  } catch (error) {
    if (token) withdrawToolPermissionAnswer(ids, token)
    throw error
  }
}
