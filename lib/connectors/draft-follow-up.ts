/**
 * What approving a held draft sets off beyond its message: a new group, who is
 * invited, who answers there from then on and a Squad run. The approval card
 * states it before the decision, and whatever did not work afterwards stays
 * findable until it is done or dropped.
 */

import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import { segmentsToPlainText } from "@cognia/plugin-contract/types/connectors/segment"
import type { ConnectorDraftPostApprovalAction, ConnectorDraftRow } from "@/lib/db/connector-types"

/** A run that has shown no result for this long has stopped, not just started. */
export const FOLLOW_UP_STALL_MS = 60_000

/** The Squad's task: the brief as it will be sent, without its headline. */
export function briefGoalOf(
  action: ConnectorDraftPostApprovalAction,
  editedSegments: readonly MessageSegment[] | undefined
): string | undefined {
  if (!editedSegments) return action.teamRun?.goal
  const editedText = segmentsToPlainText([...editedSegments]).trim()
  if (!editedText) return action.teamRun?.goal
  const prefix = action.briefTitle ? `【${action.briefTitle}】` : undefined
  if (prefix && editedText.startsWith(prefix)) {
    const stripped = editedText.slice(prefix.length).trim()
    if (stripped) return stripped
  }
  return editedText
}

/** The people the platform did not let into the new group. */
export function uninvitedMembers(action: ConnectorDraftPostApprovalAction): readonly string[] {
  return action.createdChat?.invalidMemberIds ?? []
}

/** What an approval set off here, unless a person dropped what was left of it. */
function openFollowUp(draft: ConnectorDraftRow): ConnectorDraftPostApprovalAction | undefined {
  // A relayed decision is still on its way to the Host that carries it out.
  if (draft.status !== "approved" || draft.relayDecision) return undefined
  return draft.postApprovalAction?.dismissedAt === undefined ? draft.postApprovalAction : undefined
}

/**
 * When a follow-up that is still running counts as stopped, or undefined when
 * it already ended one way or the other.
 */
export function followUpStallsAt(draft: ConnectorDraftRow): number | undefined {
  const action = openFollowUp(draft)
  if (!action || action.status === "completed" || action.status === "failed") return undefined
  return (draft.updatedAt ?? draft.createdAt) + FOLLOW_UP_STALL_MS
}

/** Whether an approved draft left a step undone that a person can still finish or drop. */
export function hasUnfinishedFollowUp(draft: ConnectorDraftRow, now: number): boolean {
  const action = openFollowUp(draft)
  if (!action) return false
  if (action.status === "failed" || uninvitedMembers(action).length > 0) return true
  const stallsAt = followUpStallsAt(draft)
  return stallsAt !== undefined && stallsAt <= now
}
