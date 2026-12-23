"use client"

/**
 * Which approval and which question of a conversation come first.
 *
 * Normally the oldest one still answerable. When the person opened the
 * conversation from a notification, the decision it named comes before the
 * rest: showing them another one first would have them answer what they did not
 * tap.
 */

import { getExternalApprovalTarget } from "@/lib/ai/agent/external/session/chat-decision-bridge"
import { useSessionPendingApprovals } from "@/stores/chat"
import { useLinkedDecision, type LinkedDecision } from "@/stores/chat/linked-decision-store"
import {
  useExternalElicitationStore,
  useSessionPendingElicitation,
  type PendingExternalElicitation,
} from "@/stores/agent/external-elicitation-store"
import type { PendingApproval } from "@cognia/agent-config-types"

export interface SessionDecisionInLine {
  approval: PendingApproval | null
  elicitation: PendingExternalElicitation | null
  /** The notification tap behind this visit, whether or not it still waits. */
  tap: LinkedDecision | null
  /** What is first in line is the decision that notification named. */
  linked: boolean
}

export function useSessionDecisionInLine(sessionId: string): SessionDecisionInLine {
  const approvals = useSessionPendingApprovals(sessionId)
  const firstElicitation = useSessionPendingElicitation(sessionId)
  const tap = useLinkedDecision(sessionId)
  const linkedElicitation = useExternalElicitationStore((s) =>
    tap
      ? (s.bySession[sessionId]?.find((e) => e.remoteDecisionId === tap.decisionId) ?? null)
      : null
  )
  const linkedApproval = tap
    ? approvals.find(
        (a) => getExternalApprovalTarget(a.requestId)?.remoteDecisionId === tap.decisionId
      )
    : undefined
  if (linkedApproval) {
    return { approval: linkedApproval, elicitation: firstElicitation, tap, linked: true }
  }
  if (linkedElicitation) {
    return { approval: null, elicitation: linkedElicitation, tap, linked: true }
  }
  return {
    approval: approvals.find((a) => a.status !== "interrupted") ?? approvals[0] ?? null,
    elicitation: firstElicitation,
    tap,
    linked: false,
  }
}
