import * as personalSinkHost from "@/lib/execution/personal-sink"
import { enqueueGoverned } from "@/lib/connectors/delivery-gateway"
import { settleOrCancelOutboundCardJob, waitForOutboundTerminal } from "@/lib/db/outbound-jobs"
import { appendAudit } from "@/lib/connectors/audit"
import { connectorVendor } from "@/lib/connectors/vendor-contribution"
import type { ConversationReference } from "@/types/connectors/event"
import type { OutboundJobRow } from "@/lib/db/connector-types"

export type ApprovalCardState =
  "approved" | "denied" | "expired" | "processed" | "failed" | "answered" | "skipped" | "cancelled"

/**
 * Edit through the durable, governed queue so transient platform errors retry.
 * Only a platform whose vendor draws a closed card settles one; elsewhere an
 * unsent card job is still cancelled so stale buttons never hit the wire (W03).
 */
export async function settleApprovalCard(input: {
  personalContext: personalSinkHost.PersonalSinkContext
  adapterId: string
  conversationKey: string
  conversationRef: ConversationReference
  surfaceId: string
  state: ApprovalCardState
  messageId?: string
  jobId?: string
  /** Optional echo rendered above the closed notice (e.g. the given answer). */
  detail?: string
  /** Optional decision metadata (who decided + Unix ms timestamp). */
  meta?: { actorName?: string; closedAtMs?: number }
}): Promise<void> {
  const closedSegment = connectorVendor(input.conversationRef.platform)?.closedApprovalSegment
  if (!closedSegment) {
    if (!input.messageId && input.jobId && typeof settleOrCancelOutboundCardJob === "function") {
      await settleOrCancelOutboundCardJob(input.jobId).catch(() => undefined)
    }
    return
  }
  try {
    const segment = await closedSegment(input.state, input.detail, input.meta)
    const idempotencyKey = `approval-state:${input.surfaceId}:${input.state}`
    let delivery: OutboundJobRow | undefined
    if (!input.messageId && input.jobId) {
      if (typeof settleOrCancelOutboundCardJob === "function") {
        const outcome = await settleOrCancelOutboundCardJob(input.jobId, {
          surfaceId: input.surfaceId,
          state: input.state,
          segments: [segment],
          idempotencyKey,
          personalContext: input.personalContext,
          conversationKey: input.conversationKey,
        })
        if (outcome.action === "cancelled" || outcome.action === "deferred") return
        if (outcome.action === "edit") delivery = outcome.job
      } else {
        delivery = await waitForOutboundTerminal(input.jobId, 5000)
      }
    }
    const messageId = input.messageId ?? delivery?.platformMessageId
    if (!messageId) return
    await enqueueGoverned({
      personalContext: input.personalContext,
      adapterId: delivery?.adapterId ?? input.adapterId,
      conversationKey: delivery?.conversationKey ?? input.conversationKey,
      request: {
        conversationRef: delivery?.request.conversationRef ?? input.conversationRef,
        ...(delivery?.request.deliveryTarget
          ? { deliveryTarget: delivery.request.deliveryTarget }
          : {}),
        editTargetMessageId: messageId,
        segments: [segment],
        metadata: { idempotencyKey },
      },
      source: "ai-run",
      authorization: { kind: "system-notice", inboundConversationKey: input.conversationKey },
    })
  } catch {
    // Presentation failure must never reverse an already applied decision.
    await appendAudit({
      adapterId: input.adapterId,
      conversationKey: input.conversationKey,
      kind: "adapter.error",
      at: Date.now(),
      reason: "approval_card_update_failed",
    }).catch(() => undefined)
  }
}
