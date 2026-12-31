/**
 * An approval card sent again to the conversation its session moved to
 * (`/resume` across channels). The question may be answered elsewhere while the
 * card is made, or while it waits in the queue, so both ends ask here whether
 * anybody still waits for the answer.
 */
import type { ConnectorCallbackBindingRow } from "@/lib/db/connector-types"
import { hasPendingApproval } from "@/lib/ai/agent/execution/hitl/approval-registry"
import { getDb } from "@/lib/db/schema"

const KEY_PREFIX = "moved-approval:"

/** The queue key of a moved card: one card per surface, however often it is retried. */
export function movedApprovalKey(surfaceId: string): string {
  return `${KEY_PREFIX}${surfaceId}`
}

/** Whether somebody still waits for the answer a card's button gives. */
export async function approvalIsOpen(
  payload: ConnectorCallbackBindingRow["payload"],
  now: number
): Promise<boolean> {
  const { interruptId, requestId, sessionId, runId } = payload ?? {}
  if (typeof interruptId === "string") {
    const interrupt = await getDb().executionRunInterrupts.get(interruptId)
    return (
      interrupt?.status === "pending" &&
      (interrupt.expiresAt === undefined || interrupt.expiresAt > now)
    )
  }
  // Without a record, the turn that asked waits in this process alone.
  return (
    typeof requestId === "string" &&
    [sessionId, runId].some(
      (owner) => typeof owner === "string" && hasPendingApproval(owner, requestId)
    )
  )
}

/** Whether a queued card is a moved one whose question has closed since. */
export async function movedApprovalClosed(idempotencyKey: string, now: number): Promise<boolean> {
  if (!idempotencyKey.startsWith(KEY_PREFIX)) return false
  const binding = await getDb()
    .connectorCallbackBindings.where("surfaceId")
    .equals(idempotencyKey.slice(KEY_PREFIX.length))
    .first()
  return !binding || !(await approvalIsOpen(binding.payload, now))
}
