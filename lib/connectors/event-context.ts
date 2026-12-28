/** Capture verified system-event delivery context before workflows observe it. */
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import {
  deliveryTargetFromEvent,
  isConnectorSystemEventKind,
} from "@cognia/plugin-contract/types/connectors/event"
import type { AuditKind } from "@cognia/plugin-contract/types/connectors/audit"
import { appendAudit } from "./audit"
import { getDb } from "@/lib/db/schema"
import {
  getConnectorConversationState,
  refreshConnectorConversationDeliveryTarget,
} from "@/lib/db/connector-conversation-state"
import { acceptConnectorSystemEvent } from "@/lib/db/connector-inbound-jobs"
import {
  ensureTriggerSubscriptions,
  listSubscribedTriggers,
  triggerKey,
} from "@/lib/workflow/runtime/trigger-subscriptions"
import type { ConnectorInboundJobRow } from "@/lib/db/connector-types"
import { isInboundRecorded, recordInbound } from "@/lib/db/inbound-ledger"
import { wasDeliveredByUs } from "./delivered-messages"
import { recordOutboundDeliveryStatus } from "@/lib/db/outbound-jobs"

/** One projection for atomic interaction capture and ordinary system audit. */
export function systemEventAuditFields(
  event: NormalizedInboundEvent,
  targetDeliveredByUs?: boolean
): Record<string, unknown> {
  const targetMessageId = event.replacesMessageId ?? event.replyTo?.messageId
  const emoji = event.segments.find((segment) => segment.type === "emoji")
  const raw = event.raw as { header?: { event_type?: unknown }; t?: unknown } | undefined
  const rawType = raw?.header?.event_type ?? raw?.t
  return {
    systemKind: event.systemKind,
    actorOpenId: event.sender.remoteUserId,
    ...(event.referral ? { referral: event.referral } : {}),
    ...(event.interaction ? { interaction: event.interaction } : {}),
    ...(event.deliveryStatus ? { deliveryStatus: event.deliveryStatus } : {}),
    ...(targetMessageId ? { targetMessageId } : {}),
    ...(targetDeliveredByUs !== undefined ? { targetDeliveredByUs } : {}),
    ...(emoji?.type === "emoji" ? { emoji: emoji.code } : {}),
    ...(typeof rawType === "string" ? { rawType } : {}),
  }
}
export function capturedSystemAuditKind(event: NormalizedInboundEvent): AuditKind | undefined {
  return event.originEventId && event.interaction && isConnectorSystemEventKind(event.systemKind)
    ? `inbound.${event.systemKind}`
    : undefined
}

/** What became of a system event at intake. */
export type SystemEventCapture =
  /** Seen before, or refused: nothing more to do. */
  | { accepted: false }
  /** `job` is the record its workflows are owed a run from, when there is one. */
  | { accepted: true; job?: ConnectorInboundJobRow }

/**
 * Whether the event's target message is one of ours. `undefined` for a kind
 * that has no target, or an event that names none.
 */
export async function systemTargetDeliveredByUs(
  event: NormalizedInboundEvent
): Promise<boolean | undefined> {
  const kind = event.systemKind
  const target = event.replacesMessageId ?? event.replyTo?.messageId
  if ((kind !== "reaction_added" && kind !== "reaction_removed" && kind !== "poke") || !target)
    return undefined
  return wasDeliveredByUs(event.adapterId, event.conversationKey, target)
}

/**
 * The workflow triggers listening for a kind of event now, to record with what
 * they are owed. Unknown while their index cannot be read; the event is taken
 * all the same.
 */
export async function listeningWorkflowTriggers(
  kind: "trigger.connector.inbound" | "trigger.connector.system"
): Promise<string[] | undefined> {
  try {
    await ensureTriggerSubscriptions()
    return listSubscribedTriggers(kind).map(triggerKey)
  } catch {
    return undefined
  }
}

/**
 * Take a system event in. The mark that says "seen" and the record its
 * workflows are owed a run from commit together: once this resolves the
 * transport may be told, whatever the workflows take.
 */
export async function captureSystemDeliveryContext(
  event: NormalizedInboundEvent,
  options?: { onDeliveryConfirmed?: (conversationKey: string) => void }
): Promise<SystemEventCapture> {
  // Reconciliation is durable/idempotent independently of best-effort observers.
  // Apply before occurrence dedup so a prior downstream failure cannot lose evidence.
  const confirmed = event.deliveryStatus
    ? await recordOutboundDeliveryStatus({
        adapterId: event.adapterId,
        conversationKey: event.conversationKey,
        timestamp: event.timestamp,
        update: event.deliveryStatus,
      })
    : undefined
  if (confirmed?.status === "sent") {
    try {
      options?.onDeliveryConfirmed?.(confirmed.conversationKey)
    } catch {
      /* observational callback */
    }
  }
  const owesWorkflows = isConnectorSystemEventKind(event.systemKind)
  if (!event.originEventId && !owesWorkflows) return { accepted: true }
  // Read before the transaction, which the index's own reads would end.
  const listening = owesWorkflows
    ? await listeningWorkflowTriggers("trigger.connector.system")
    : undefined
  const db = getDb()
  const recordWork = async (): Promise<SystemEventCapture> => {
    const job = owesWorkflows
      ? await acceptConnectorSystemEvent(event, Date.now(), listening)
      : undefined
    return { accepted: true, ...(job ? { job } : {}) }
  }
  if (!event.originEventId)
    return db.transaction("rw", db.connectorInboundJobs, db.conversationOverrides, recordWork)
  // A reply window or a consent is kept by its time; one from the future would
  // outlast every real one. Any other event is taken whatever this clock says.
  if (
    (event.passiveEvent || event.deliveryPermissionChange) &&
    (!Number.isFinite(event.timestamp) || event.timestamp > Date.now() + 60_000)
  )
    return { accepted: false }
  const dedup = `system:${event.originEventId}`
  return db.transaction(
    "rw",
    db.connectorConversationStates,
    db.inboundLedger,
    db.connectorAudit,
    db.connectorInboundJobs,
    db.conversationOverrides,
    async (): Promise<SystemEventCapture> => {
      if (await isInboundRecorded(event.adapterId, dedup, "inbound", event.conversationKey))
        return { accepted: false }
      const kind = capturedSystemAuditKind(event)
      if (kind) {
        await appendAudit({
          adapterId: event.adapterId,
          conversationKey: event.conversationKey,
          kind,
          at: Date.now(),
          fields: systemEventAuditFields(event, await systemTargetDeliveredByUs(event)),
        })
      }
      const current = await getConnectorConversationState(event.conversationKey)
      if (
        (event.passiveEvent || event.deliveryPermissionChange) &&
        (!current?.deliveryTarget || current.deliveryTarget.refreshedAt <= event.timestamp)
      )
        await refreshConnectorConversationDeliveryTarget(deliveryTargetFromEvent(event))
      if (
        event.deliveryPermissionChange &&
        (!current?.deliveryPermissions || current.deliveryPermissions.updatedAt <= event.timestamp)
      )
        await db.connectorConversationStates.update(event.conversationKey, {
          deliveryPermissions: {
            proactive: event.deliveryPermissionChange.proactive,
            updatedAt: event.timestamp,
          },
        })
      await recordInbound(event.adapterId, dedup, "inbound", event.conversationKey)
      return recordWork()
    }
  )
}
