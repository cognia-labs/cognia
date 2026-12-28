import type { ConversationDeliveryTarget } from "@cognia/plugin-contract/types/connectors/event"
import type { ConnectorConversationStateRow } from "./connector-types"
import { getDb } from "./schema"

export async function getConnectorConversationState(
  conversationKey: string
): Promise<ConnectorConversationStateRow | undefined> {
  return getDb().connectorConversationStates.get(conversationKey)
}

function observedUnionGroupOpenId(
  deliveryTarget: ConversationDeliveryTarget | undefined
): string | undefined {
  const value = deliveryTarget?.conversationRef?.unionGroupOpenId
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/**
 * Where to reach the chat, as the message sent last says. History that turns up
 * late must not move a reply back to an older topic or message.
 */
function latestTarget(
  existing: ConnectorConversationStateRow | undefined,
  deliveryTarget: ConversationDeliveryTarget
): ConversationDeliveryTarget {
  const known = existing?.deliveryTarget
  return known && deliveryTarget.refreshedAt < known.refreshedAt ? known : deliveryTarget
}

/** Refresh delivery coordinates for every accepted transport event. */
export async function refreshConnectorConversationDeliveryTarget(
  deliveryTarget: ConversationDeliveryTarget,
  options: {
    deliveryReadiness?: ConnectorConversationStateRow["deliveryReadiness"]
    now?: number
  } = {}
): Promise<ConnectorConversationStateRow> {
  const db = getDb()
  return db.transaction("rw", db.connectorConversationStates, async () => {
    const existing = await getConnectorConversationState(deliveryTarget.address.conversationKey)
    const now = options.now ?? Date.now()
    const readiness =
      options.deliveryReadiness === "all_messages_verified" ||
      existing?.deliveryReadiness === "all_messages_verified"
        ? "all_messages_verified"
        : (options.deliveryReadiness ?? existing?.deliveryReadiness ?? "unknown")
    const qqUnionGroupOpenId =
      observedUnionGroupOpenId(deliveryTarget) ?? existing?.qqUnionGroupOpenId
    const row: ConnectorConversationStateRow = {
      conversationKey: deliveryTarget.address.conversationKey,
      adapterId: deliveryTarget.address.adapterId,
      activationStatus: existing?.activationStatus ?? "inactive",
      activatedBy: existing?.activatedBy,
      activatedAt: existing?.activatedAt,
      lastHumanActivityAt: existing?.lastHumanActivityAt,
      expiresAt: existing?.expiresAt,
      dispatchMode: existing?.dispatchMode,
      deliveryReadiness: readiness,
      deliveryTarget: latestTarget(existing, deliveryTarget),
      deliveryPermissions: existing?.deliveryPermissions,
      historyCursor: existing?.historyCursor,
      ...(existing?.recoveryCursor ? { recoveryCursor: existing.recoveryCursor } : {}),
      ...(existing?.historyRead ? { historyRead: existing.historyRead } : {}),
      ...(existing?.accountId ? { accountId: existing.accountId } : {}),
      ...(existing?.lastPrincipalId ? { lastPrincipalId: existing.lastPrincipalId } : {}),
      ...(qqUnionGroupOpenId ? { qqUnionGroupOpenId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    await getDb().connectorConversationStates.put(row)
    return row
  })
}

// Live delivery advances the observed watermark, never the offline recovery checkpoint.
function liveCursors(
  existing: ConnectorConversationStateRow | undefined,
  sourceTimestamp?: number
) {
  const previous = existing?.historyCursor
  const historyCursor =
    sourceTimestamp === undefined ||
    (previous?.afterTimestamp !== undefined && sourceTimestamp <= previous.afterTimestamp)
      ? previous
      : { afterTimestamp: sourceTimestamp }
  const recoveryCursor = existing?.recoveryCursor ?? previous ?? historyCursor
  return { historyCursor, ...(recoveryCursor ? { recoveryCursor } : {}) }
}

/** Catch-up replays history at its own time: it never undoes what a later message set. */
const isOlderActivity = (existing: ConnectorConversationStateRow, at: number): boolean =>
  existing.lastHumanActivityAt !== undefined && at < existing.lastHumanActivityAt

export async function activateConnectorConversation(
  deliveryTarget: ConversationDeliveryTarget,
  options: { activatedBy: string; expiresAt: number; sourceTimestamp?: number; now?: number }
): Promise<ConnectorConversationStateRow> {
  const now = options.now ?? Date.now()
  const db = getDb()
  return db.transaction("rw", db.connectorConversationStates, async () => {
    const existing = await getConnectorConversationState(deliveryTarget.address.conversationKey)
    const qqUnionGroupOpenId =
      observedUnionGroupOpenId(deliveryTarget) ?? existing?.qqUnionGroupOpenId
    const row: ConnectorConversationStateRow = {
      conversationKey: deliveryTarget.address.conversationKey,
      adapterId: deliveryTarget.address.adapterId,
      ...(existing && isOlderActivity(existing, now)
        ? {
            activationStatus: existing.activationStatus,
            activatedBy: existing.activatedBy,
            activatedAt: existing.activatedAt,
            lastHumanActivityAt: existing.lastHumanActivityAt,
            expiresAt: existing.expiresAt,
          }
        : {
            activationStatus: "active",
            activatedBy: options.activatedBy,
            activatedAt: existing?.activatedAt ?? now,
            lastHumanActivityAt: now,
            expiresAt: options.expiresAt,
          }),
      dispatchMode: existing?.dispatchMode,
      deliveryReadiness: existing?.deliveryReadiness ?? "unknown",
      deliveryTarget: latestTarget(existing, deliveryTarget),
      deliveryPermissions: existing?.deliveryPermissions,
      ...liveCursors(existing, options.sourceTimestamp),
      ...(existing?.historyRead ? { historyRead: existing.historyRead } : {}),
      ...(existing?.accountId ? { accountId: existing.accountId } : {}),
      ...(existing?.lastPrincipalId ? { lastPrincipalId: existing.lastPrincipalId } : {}),
      ...(qqUnionGroupOpenId ? { qqUnionGroupOpenId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: Math.max(now, existing?.updatedAt ?? 0),
    }
    await getDb().connectorConversationStates.put(row)
    return row
  })
}

export async function touchConnectorConversation(
  conversationKey: string,
  options: {
    deliveryTarget?: ConversationDeliveryTarget
    expiresAt?: number
    sourceTimestamp?: number
    now?: number
  }
): Promise<ConnectorConversationStateRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.connectorConversationStates, async () => {
    const existing = await getConnectorConversationState(conversationKey)
    if (!existing) return undefined
    const now = options.now ?? Date.now()
    const qqUnionGroupOpenId =
      observedUnionGroupOpenId(options.deliveryTarget) ?? existing.qqUnionGroupOpenId
    const older = isOlderActivity(existing, now)
    const row: ConnectorConversationStateRow = {
      ...existing,
      ...(options.deliveryTarget
        ? { deliveryTarget: latestTarget(existing, options.deliveryTarget) }
        : {}),
      ...(options.expiresAt !== undefined && !older ? { expiresAt: options.expiresAt } : {}),
      ...liveCursors(existing, options.sourceTimestamp),
      ...(qqUnionGroupOpenId ? { qqUnionGroupOpenId } : {}),
      ...(older ? {} : { lastHumanActivityAt: now }),
      updatedAt: Math.max(now, existing.updatedAt),
    }
    await getDb().connectorConversationStates.put(row)
    return row
  })
}

export async function closeConnectorConversation(
  conversationKey: string,
  options: { now?: number } = {}
): Promise<ConnectorConversationStateRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.connectorConversationStates, async () => {
    const existing = await getConnectorConversationState(conversationKey)
    if (!existing) return undefined
    const row: ConnectorConversationStateRow = {
      ...existing,
      activationStatus: "inactive",
      expiresAt: undefined,
      updatedAt: options.now ?? Date.now(),
    }
    await getDb().connectorConversationStates.put(row)
    return row
  })
}

/**
 * Best-effort account/principal denorm on the conversation state row (Lark
 * unified identity, plan 2026-07-24 P1.4). No-op when the row does not exist
 * yet — the delivery-target refresh owns row creation.
 */
export async function stampConnectorConversationPrincipal(
  conversationKey: string,
  stamp: { localAccountId: string; principalId: string },
  options: { now?: number } = {}
): Promise<void> {
  const existing = await getConnectorConversationState(conversationKey)
  if (!existing) return
  await getDb().connectorConversationStates.update(conversationKey, {
    accountId: stamp.localAccountId,
    lastPrincipalId: stamp.principalId,
    updatedAt: options.now ?? Date.now(),
  })
}
