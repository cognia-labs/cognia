/**
 * Durable, conversation-scoped QQ message ID ↔ quote-index aliases.
 * Reuses the ledger's existing compound index; no table/version migration.
 * Kept apart from pure wire parsing so a database failure cannot erase input
 * or make an already delivered message look retryable.
 */
import { getDb } from "@/lib/db/schema"
import type { InboundLedgerRow } from "@/lib/db/connector-types"
import { qqReferenceIndex, type QQScene } from "./parse"

import { hydrateQQPassiveReplies } from "./serialize"
import type { QQGatewaySessionState, QQGatewaySessionStore } from "./gateway-client"

interface QQReferenceScope {
  adapterId: string
  scene: QQScene
  sceneId: string
}
interface QQReference {
  messageId: string
  referenceIndex: string
}
const NAMESPACE = "qq-reference" as const
const PASSIVE_NAMESPACE = "qq-passive" as const
const GATEWAY_SESSION_NAMESPACE = "qq-gateway-session" as const
const ROW_CAP = 10_000
const PASSIVE_ROW_CAP = 2_000
const GATEWAY_SESSION_MAX_AGE_MS = 5 * 60_000

function key(scope: QQReferenceScope, kind: "id" | "index", value: string): string {
  return JSON.stringify([scope.scene, scope.sceneId, kind, value])
}

/** A conflict poisons both directions instead of silently picking a parent. */
export async function recordQQReference(
  scope: QQReferenceScope,
  messageId: string,
  referenceIndex: string,
  cap = ROW_CAP
): Promise<void> {
  if (
    !scope.adapterId ||
    !scope.sceneId ||
    !qqReferenceIndex(messageId) ||
    !qqReferenceIndex(referenceIndex)
  )
    return
  const db = getDb()
  await db.transaction("rw", db.inboundLedger, async () => {
    const keys = [key(scope, "id", messageId), key(scope, "index", referenceIndex)]
    const rows = await Promise.all(
      keys.map((id) =>
        db.inboundLedger
          .where("[adapterId+namespace+platformMessageId]")
          .equals([scope.adapterId, NAMESPACE, id])
          .first()
      )
    )
    const conflict = rows.some(
      (row) =>
        row &&
        (!row.qqReference ||
          row.qqReference.messageId !== messageId ||
          row.qqReference.referenceIndex !== referenceIndex)
    )
    const invalidated = new Set(keys)
    if (conflict)
      for (const row of rows)
        if (row?.qqReference) {
          invalidated.add(key(scope, "id", row.qqReference.messageId))
          invalidated.add(key(scope, "index", row.qqReference.referenceIndex))
        }
    const now = Date.now()
    await db.inboundLedger.bulkPut(
      [...invalidated].map((id): InboundLedgerRow => ({
        id: `${scope.adapterId}:${NAMESPACE}:${id}`,
        adapterId: scope.adapterId,
        namespace: NAMESPACE,
        platformMessageId: id,
        receivedAt: now,
        qqReference: conflict ? null : { messageId, referenceIndex },
      }))
    )
    const adapterRows = await db.inboundLedger
      .where("adapterId")
      .equals(scope.adapterId)
      .filter((row) => row.namespace === NAMESPACE)
      .sortBy("receivedAt")
    const overflow = adapterRows.length - cap
    if (overflow > 0) {
      await db.inboundLedger.bulkDelete(adapterRows.slice(0, overflow).map((row) => row.id))
    }
  })
}

/**
 * Hydrate durably persisted passive reply slots for `(adapterId, msgId)` into
 * memory so restarts preserve live passive-reply budgets (QQ-A04).
 */
export async function loadQQPassiveReplies(
  adapterId: string,
  msgId: string,
  now = Date.now()
): Promise<void> {
  if (!adapterId || !msgId) return
  try {
    const db = getDb()
    const row = await db.inboundLedger.get(`${adapterId}:${PASSIVE_NAMESPACE}:${msgId}`)
    if (row?.qqPassive && row.qqPassive.expiresAt > now) {
      hydrateQQPassiveReplies(adapterId, msgId, row.qqPassive.keys, row.qqPassive.expiresAt)
    }
    // Also recover any committed stream slot whose qq-stream checkpoint landed
    // before qq-passive could flush (crash-safe continuity, QQ-A04).
    const streamRows = await db.inboundLedger
      .where("adapterId")
      .equals(adapterId)
      .filter((item) => {
        if (item.namespace !== "qq-stream" || !item.qqStream) return false
        const st = item.qqStream
        if (st.mode || st.index <= 0) return false
        const id = st.eventId ? `event:${st.eventId}` : st.msgId
        return id === msgId
      })
      .toArray()
    if (streamRows.length > 0) {
      const keys: string[] = []
      let maxExpiresAt = 0
      for (const item of streamRows) {
        const st = item.qqStream!
        const expiresAt = st.receivedAt + (st.eventId ? 5 * 60_000 : 60 * 60_000)
        if (expiresAt > now) {
          keys.push(`qq-stream:${st.streamKey}`)
          if (expiresAt > maxExpiresAt) maxExpiresAt = expiresAt
        }
      }
      if (keys.length > 0) {
        hydrateQQPassiveReplies(adapterId, msgId, keys, maxExpiresAt)
      }
    }
  } catch {
    // Best-effort hydration: in-memory accounting still protects the current run.
  }
}

/** Durably record one passive reply slot for `(adapterId, msgId)` (QQ-A04). */
export async function persistQQPassiveReply(
  adapterId: string,
  msgId: string,
  replyKey: string,
  expiresAt: number,
  now = Date.now()
): Promise<void> {
  if (!adapterId || !msgId || !replyKey) return
  try {
    const db = getDb()
    const id = `${adapterId}:${PASSIVE_NAMESPACE}:${msgId}`
    await db.transaction("rw", db.inboundLedger, async () => {
      const prior = await db.inboundLedger.get(id)
      const keys = new Set<string>(
        prior?.qqPassive && prior.qqPassive.expiresAt > now ? prior.qqPassive.keys : []
      )
      keys.add(replyKey)
      const nextExpiresAt = Math.max(prior?.qqPassive?.expiresAt ?? 0, expiresAt)
      await db.inboundLedger.put({
        id,
        adapterId,
        namespace: PASSIVE_NAMESPACE,
        platformMessageId: msgId,
        receivedAt: now,
        qqPassive: { keys: [...keys], expiresAt: nextExpiresAt },
      })
      const rows = await db.inboundLedger
        .where("adapterId")
        .equals(adapterId)
        .filter((row) => row.namespace === PASSIVE_NAMESPACE)
        .toArray()
      const expired = rows.filter((row) => row.id !== id && (row.qqPassive?.expiresAt ?? 0) <= now)
      if (expired.length) await db.inboundLedger.bulkDelete(expired.map((row) => row.id))
      const live = rows.filter((row) => !expired.includes(row))
      if (live.length > PASSIVE_ROW_CAP) {
        live.sort((a, b) => a.receivedAt - b.receivedAt)
        const overflow = live.slice(0, live.length - PASSIVE_ROW_CAP).filter((row) => row.id !== id)
        if (overflow.length) await db.inboundLedger.bulkDelete(overflow.map((row) => row.id))
      }
    })
  } catch {
    // Best-effort durable sync; in-memory reservation remains authoritative for the turn.
  }
}

/** Remove a passive reply key persisted prior to a pre-send abort (QQ-A02/A03/A04). */
export async function unpersistQQPassiveReply(
  adapterId: string,
  msgId: string,
  replyKey: string
): Promise<void> {
  if (!adapterId || !msgId || !replyKey) return
  try {
    const db = getDb()
    const id = `${adapterId}:${PASSIVE_NAMESPACE}:${msgId}`
    await db.transaction("rw", db.inboundLedger, async () => {
      const prior = await db.inboundLedger.get(id)
      if (!prior?.qqPassive) return
      const nextKeys = prior.qqPassive.keys.filter((k) => k !== replyKey)
      if (nextKeys.length === 0) await db.inboundLedger.delete(id)
      else
        await db.inboundLedger.put({
          ...prior,
          qqPassive: { ...prior.qqPassive, keys: nextKeys },
        })
    })
  } catch {
    // Best-effort rollback.
  }
}

/** Scoped durable Gateway session store keyed by `(adapterId, intents)` (QQ-06). */
export function createQQGatewaySessionStore(
  adapterId: string,
  intents: number,
  maxAgeMs = GATEWAY_SESSION_MAX_AGE_MS
): QQGatewaySessionStore {
  const rowId = `${adapterId}:${GATEWAY_SESSION_NAMESPACE}:${intents}`
  return {
    load: async (): Promise<QQGatewaySessionState | null> => {
      try {
        const row = await getDb().inboundLedger.get(rowId)
        const saved = row?.qqGatewaySession
        if (
          !saved ||
          saved.intents !== intents ||
          !saved.sessionId ||
          Date.now() - saved.updatedAt > maxAgeMs
        ) {
          return null
        }
        return {
          sessionId: saved.sessionId,
          sequence: saved.sequence,
          ...(saved.selfId ? { selfId: saved.selfId } : {}),
        }
      } catch {
        return null
      }
    },
    save: async (state: QQGatewaySessionState): Promise<void> => {
      try {
        const now = Date.now()
        await getDb().inboundLedger.put({
          id: rowId,
          adapterId,
          namespace: GATEWAY_SESSION_NAMESPACE,
          platformMessageId: String(intents),
          receivedAt: now,
          qqGatewaySession: {
            sessionId: state.sessionId,
            sequence: state.sequence,
            ...(state.selfId ? { selfId: state.selfId } : {}),
            intents,
            updatedAt: now,
          },
        })
      } catch {
        // Best-effort persistence; gateway remains functional without it.
      }
    },
    clear: async (): Promise<void> => {
      try {
        const db = getDb()
        const rows = await db.inboundLedger
          .where("adapterId")
          .equals(adapterId)
          .filter((row) => row.namespace === GATEWAY_SESSION_NAMESPACE)
          .primaryKeys()
        if (rows.length) await db.inboundLedger.bulkDelete(rows as string[])
      } catch {
        // Best-effort clear.
      }
    },
  }
}

/** Verify both directions: pruning or corruption fails closed. */
export async function findQQReference(
  scope: QQReferenceScope,
  target: { messageId: string } | { referenceIndex: string }
): Promise<QQReference | undefined> {
  try {
    const db = getDb()
    return await db.transaction("r", db.inboundLedger, async () => {
      const kind = "messageId" in target ? "id" : "index"
      const value = "messageId" in target ? target.messageId : target.referenceIndex
      if (!qqReferenceIndex(value)) return undefined
      const row = await db.inboundLedger
        .where("[adapterId+namespace+platformMessageId]")
        .equals([scope.adapterId, NAMESPACE, key(scope, kind, value)])
        .first()
      const reference = row?.qqReference
      if (!reference) return undefined
      const reverse = await db.inboundLedger
        .where("[adapterId+namespace+platformMessageId]")
        .equals([
          scope.adapterId,
          NAMESPACE,
          key(
            scope,
            kind === "id" ? "index" : "id",
            kind === "id" ? reference.referenceIndex : reference.messageId
          ),
        ])
        .first()
      return reverse?.qqReference?.messageId === reference.messageId &&
        reverse.qqReference.referenceIndex === reference.referenceIndex
        ? reference
        : undefined
    })
  } catch {
    // Unavailable aliases must never be guessed or used as real message IDs.
    return undefined
  }
}
