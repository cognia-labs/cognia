import type { ConversationDeliveryTarget } from "@/types/connectors/event"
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

/** Refresh delivery coordinates for every accepted transport event. */
export async function refreshConnectorConversationDeliveryTarget(
  deliveryTarget: ConversationDeliveryTarget,
  options: {
    deliveryReadiness?: ConnectorConversationStateRow["deliveryReadiness"]
    now?: number
  } = {}
): Promise<ConnectorConversationStateRow> {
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
    deliveryTarget,
    deliveryPermissions: existing?.deliveryPermissions,
    historyCursor: existing?.historyCursor,
    ...(existing?.recoveryCursor ? { recoveryCursor: existing.recoveryCursor } : {}),
    ...(existing?.accountId ? { accountId: existing.accountId } : {}),
    ...(existing?.lastPrincipalId ? { lastPrincipalId: existing.lastPrincipalId } : {}),
    ...(qqUnionGroupOpenId ? { qqUnionGroupOpenId } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await getDb().connectorConversationStates.put(row)
  return row
}

export async function activateConnectorConversation(
  deliveryTarget: ConversationDeliveryTarget,
  options: { activatedBy: string; expiresAt: number; sourceTimestamp?: number; now?: number }
): Promise<ConnectorConversationStateRow> {
  const now = options.now ?? Date.now()
  const existing = await getConnectorConversationState(deliveryTarget.address.conversationKey)
  const qqUnionGroupOpenId =
    observedUnionGroupOpenId(deliveryTarget) ?? existing?.qqUnionGroupOpenId
  const row: ConnectorConversationStateRow = {
    conversationKey: deliveryTarget.address.conversationKey,
    adapterId: deliveryTarget.address.adapterId,
    activationStatus: "active",
    activatedBy: options.activatedBy,
    activatedAt: existing?.activatedAt ?? now,
    lastHumanActivityAt: now,
    expiresAt: options.expiresAt,
    dispatchMode: existing?.dispatchMode,
    deliveryReadiness: existing?.deliveryReadiness ?? "unknown",
    deliveryTarget,
    deliveryPermissions: existing?.deliveryPermissions,
    historyCursor:
      options.sourceTimestamp !== undefined
        ? { afterTimestamp: options.sourceTimestamp }
        : existing?.historyCursor,
    // A06: preserve an existing recovery checkpoint so live traffic arriving
    // right after reconnect never erases an unrecovered offline gap.
    ...(existing?.recoveryCursor
      ? { recoveryCursor: existing.recoveryCursor }
      : existing?.historyCursor
        ? {
            recoveryCursor: {
              afterTimestamp: existing.historyCursor.afterTimestamp,
              pageToken: existing.historyCursor.pageToken,
            },
          }
        : options.sourceTimestamp !== undefined
          ? { recoveryCursor: { afterTimestamp: options.sourceTimestamp } }
          : {}),
    ...(existing?.accountId ? { accountId: existing.accountId } : {}),
    ...(existing?.lastPrincipalId ? { lastPrincipalId: existing.lastPrincipalId } : {}),
    ...(qqUnionGroupOpenId ? { qqUnionGroupOpenId } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await getDb().connectorConversationStates.put(row)
  return row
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
  const existing = await getConnectorConversationState(conversationKey)
  if (!existing) return undefined
  const now = options.now ?? Date.now()
  const qqUnionGroupOpenId =
    observedUnionGroupOpenId(options.deliveryTarget) ?? existing.qqUnionGroupOpenId
  const row: ConnectorConversationStateRow = {
    ...existing,
    ...(options.deliveryTarget ? { deliveryTarget: options.deliveryTarget } : {}),
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
    ...(options.sourceTimestamp !== undefined
      ? {
          historyCursor: { afterTimestamp: options.sourceTimestamp },
          // A06: seed `recoveryCursor` from the prior watermark if absent, and
          // never overwrite an existing recovery checkpoint with a newer live
          // timestamp.
          ...(existing.recoveryCursor
            ? {}
            : {
                recoveryCursor: existing.historyCursor
                  ? {
                      afterTimestamp: existing.historyCursor.afterTimestamp,
                      ...(existing.historyCursor.pageToken
                        ? { pageToken: existing.historyCursor.pageToken }
                        : {}),
                    }
                  : { afterTimestamp: options.sourceTimestamp },
              }),
        }
      : {}),
    ...(qqUnionGroupOpenId ? { qqUnionGroupOpenId } : {}),
    lastHumanActivityAt: now,
    updatedAt: now,
  }
  await getDb().connectorConversationStates.put(row)
  return row
}

export async function closeConnectorConversation(
  conversationKey: string,
  options: { now?: number } = {}
): Promise<ConnectorConversationStateRow | undefined> {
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
}

/**
 * Best-effort account/principal denorm on the conversation state row (Lark
 * unified identity, plan 2026-07-24 P1.4). No-op when the row does not exist
 * yet — the delivery-target refresh owns row creation.
 */
export async function stampConnectorConversationPrincipal(
  conversationKey: string,
  stamp: { accountId: string; principalId: string },
  options: { now?: number } = {}
): Promise<void> {
  const existing = await getConnectorConversationState(conversationKey)
  if (!existing) return
  await getDb().connectorConversationStates.update(conversationKey, {
    accountId: stamp.accountId,
    lastPrincipalId: stamp.principalId,
    updatedAt: options.now ?? Date.now(),
  })
}
