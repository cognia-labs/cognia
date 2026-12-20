/**
 * Operator-confirmed cross-app QQ Official group linking via `union_group_openid` (QQ-12).
 *
 * QQ Official Bots scope `group_openid` per bot app, while third-party bound
 * apps may also receive a shared `union_group_openid` on group events.
 *
 * Security & isolation invariants:
 *   - `union_group_openid` is NEVER auto-merged into a shared `conversationKey`.
 *   - Routing keys, passive reply quotas, overrides, and permissions ALWAYS
 *     remain strictly isolated per app-scoped `qq-official:${adapterId}:${group_openid}`.
 *   - Cross-app correlation requires explicit operator confirmation, verified
 *     against actual `qqUnionGroupOpenId` observations recorded in
 *     `connectorConversationStates` for BOTH distinct QQ adapters.
 *   - Confirmed links persist in `inboundLedger` under `"qq-group-link"`
 *     (exempt from `pruneOldest`) with canonical pair keys so confirmation is
 *     symmetric and idempotent.
 */

import type { InboundLedgerRow, QQGroupLinkRecord } from "@/lib/db/connector-types"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import { getDb } from "@/lib/db/schema"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"

const LINK_NAMESPACE = "qq-group-link" as const
const LINK_LEDGER_ADAPTER = "qq-official"

export interface CandidateQQGroupLink {
  conversationKey: string
  adapterId: string
  groupOpenId: string
  unionGroupOpenId: string
  alreadyLinked: boolean
}

export class QQGroupLinkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "QQGroupLinkError"
  }
}

function canonicalPairKey(a: string, b: string): string {
  return [a, b].sort().join("|")
}

function rowIdForPair(a: string, b: string): string {
  return `${LINK_LEDGER_ADAPTER}:${LINK_NAMESPACE}:${canonicalPairKey(a, b)}`
}

function assertQQConversationKey(key: string): { adapterId: string; groupOpenId: string } {
  let parsed: ReturnType<typeof parseConversationKey>
  try {
    parsed = parseConversationKey(key)
  } catch {
    throw new QQGroupLinkError(`Invalid QQ conversation key: ${key}`)
  }
  if (parsed.platform !== "qq-official" || !parsed.adapterId || !parsed.remoteChatId) {
    throw new QQGroupLinkError(`Expected a qq-official conversation key, got: ${key}`)
  }
  return { adapterId: parsed.adapterId, groupOpenId: parsed.remoteChatId }
}

/**
 * List confirmed cross-app QQ group links, optionally filtered to links
 * involving a specific conversation key.
 */
export async function listConfirmedQQGroupLinks(
  conversationKey?: string
): Promise<QQGroupLinkRecord[]> {
  const rows = await getDb().inboundLedger.where("namespace").equals(LINK_NAMESPACE).toArray()
  const records = rows
    .map((row) => row.qqGroupLink)
    .filter((link): link is QQGroupLinkRecord => Boolean(link))
  if (!conversationKey) return records
  return records.filter(
    (link) =>
      link.primaryConversationKey === conversationKey ||
      link.linkedConversationKey === conversationKey
  )
}

/**
 * Discover other QQ Official app-scoped group conversations that have observed
 * the exact same `union_group_openid` as `conversationKey`.
 *
 * Strictly read-only discovery — never merges sessions or grants permissions.
 */
export async function findCandidateUnionGroups(
  conversationKey: string
): Promise<CandidateQQGroupLink[]> {
  const source = assertQQConversationKey(conversationKey)
  const sourceState = await getConnectorConversationState(conversationKey)
  const unionGroupOpenId = sourceState?.qqUnionGroupOpenId?.trim()
  if (!unionGroupOpenId) return []

  const [allStates, existingLinks] = await Promise.all([
    getDb().connectorConversationStates.toArray(),
    listConfirmedQQGroupLinks(conversationKey),
  ])
  const linkedPeers = new Set(
    existingLinks.map((link) =>
      link.primaryConversationKey === conversationKey
        ? link.linkedConversationKey
        : link.primaryConversationKey
    )
  )

  const candidates: CandidateQQGroupLink[] = []
  for (const state of allStates) {
    if (state.conversationKey === conversationKey) continue
    if (state.qqUnionGroupOpenId !== unionGroupOpenId) continue
    if (state.deliveryTarget?.address.platform !== "qq-official") continue
    if (state.deliveryTarget?.address.scopeKind !== "group") continue
    if (state.adapterId === source.adapterId) continue
    candidates.push({
      conversationKey: state.conversationKey,
      adapterId: state.adapterId,
      groupOpenId: state.deliveryTarget.address.containerId,
      unionGroupOpenId,
      alreadyLinked: linkedPeers.has(state.conversationKey),
    })
  }
  return candidates
}

/**
 * Explicitly confirm a cross-app link between two distinct QQ Official group
 * conversations that both observed the same `union_group_openid`.
 *
 * Fails closed unless both conversations exist in `connectorConversationStates`,
 * belong to distinct `qq-official` adapters, are group scopes, and actually
 * observed the supplied `unionGroupOpenId`.
 */
export async function confirmQQGroupLink(input: {
  primaryConversationKey: string
  linkedConversationKey: string
  unionGroupOpenId: string
  confirmedBy: string
  now?: number
}): Promise<QQGroupLinkRecord> {
  const unionGroupOpenId = input.unionGroupOpenId.trim()
  const confirmedBy = input.confirmedBy.trim()
  if (!unionGroupOpenId) throw new QQGroupLinkError("unionGroupOpenId is required")
  if (!confirmedBy) throw new QQGroupLinkError("confirmedBy operator identity is required")

  const primary = assertQQConversationKey(input.primaryConversationKey)
  const linked = assertQQConversationKey(input.linkedConversationKey)
  if (input.primaryConversationKey === input.linkedConversationKey) {
    throw new QQGroupLinkError("Cannot link a QQ group conversation to itself")
  }
  if (primary.adapterId === linked.adapterId) {
    throw new QQGroupLinkError(
      "Cross-app QQ group linking requires two distinct qq-official adapters"
    )
  }

  const [primaryState, linkedState] = await Promise.all([
    getConnectorConversationState(input.primaryConversationKey),
    getConnectorConversationState(input.linkedConversationKey),
  ])
  if (!primaryState || !linkedState) {
    throw new QQGroupLinkError(
      "Both QQ group conversations must have observed state before linking"
    )
  }
  if (
    primaryState.deliveryTarget.address.scopeKind !== "group" ||
    linkedState.deliveryTarget.address.scopeKind !== "group"
  ) {
    throw new QQGroupLinkError("QQ group linking only applies to group conversations")
  }
  if (
    primaryState.qqUnionGroupOpenId !== unionGroupOpenId ||
    linkedState.qqUnionGroupOpenId !== unionGroupOpenId
  ) {
    throw new QQGroupLinkError(
      "Both QQ group conversations must have observed the matching union_group_openid"
    )
  }

  const now = input.now ?? Date.now()
  const record: QQGroupLinkRecord = {
    unionGroupOpenId,
    primaryConversationKey: input.primaryConversationKey,
    linkedConversationKey: input.linkedConversationKey,
    confirmedBy,
    confirmedAt: now,
  }
  const pairKey = canonicalPairKey(input.primaryConversationKey, input.linkedConversationKey)
  const row: InboundLedgerRow = {
    id: rowIdForPair(input.primaryConversationKey, input.linkedConversationKey),
    adapterId: LINK_LEDGER_ADAPTER,
    namespace: LINK_NAMESPACE,
    platformMessageId: pairKey,
    receivedAt: now,
    qqGroupLink: record,
  }
  await getDb().inboundLedger.put(row)
  return record
}

/** Remove an operator-confirmed cross-app QQ group link. Returns true if one existed. */
export async function unlinkQQGroupLink(
  conversationKeyA: string,
  conversationKeyB: string
): Promise<boolean> {
  const id = rowIdForPair(conversationKeyA, conversationKeyB)
  const existing = await getDb().inboundLedger.get(id)
  if (!existing) return false
  await getDb().inboundLedger.delete(id)
  return true
}
