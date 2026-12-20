// Dexie access for Notification V2 digest/aggregate members (v227).
//
// Each row is one fact folded into a digest bucket — the durable crash-
// recovery evidence that lets a restarted projector flush exactly the members
// that joined before the crash, with no double-count. `aggregateKey` names
// the bucket (`{scopeKey}:{template-rendered}`); `bucketOpenedAt` bounds the
// window so a late event after close joins the NEXT bucket, never a sealed
// one.

import { nanoid } from "nanoid"
import { getDb, type CogniaDB } from "./schema"
import type { NotificationAggregateMember } from "@cognia/plugin-contract/types/notifications/delivery"
import type { NotificationLevel } from "@/types/notifications"
import type { NotificationCategory } from "@cognia/plugin-contract/types/notifications/decision"

export type { NotificationAggregateMember }

/**
 * Persisted digest member row, carrying optional route & render fields so the
 * digest-flush sweep can render and deliver the combined summary deterministically
 * even when individual inbox records were coalesced or pruned.
 */
export interface StoredNotificationAggregateMember extends NotificationAggregateMember {
  subscriptionId?: string
  targetId?: string
  effectiveProfileId?: string
  title?: string
  body?: string
  level?: NotificationLevel
  category?: NotificationCategory
  maxClassification?: "public" | "internal" | "confidential" | "restricted"
  runId?: string
  sessionId?: string
}

/** Fold a fact into a bucket — one member row per (aggregateKey, targetId, notificationId). */
export async function addAggregateMember(
  input: Omit<StoredNotificationAggregateMember, "id" | "createdAt" | "joinedAt"> & {
    joinedAt?: number
  },
  txDb?: CogniaDB
): Promise<StoredNotificationAggregateMember> {
  const db = txDb ?? getDb()
  const now = Date.now()
  const run = async (): Promise<StoredNotificationAggregateMember> => {
    // Idempotent join — re-adding the same fact to the same open bucket/route is a
    // no-op (crash recovery replays the fold without double-counting).
    const existing = await db.notificationAggregateMembers
      .where("aggregateKey")
      .equals(input.aggregateKey)
      .filter((m) => {
        const stored = m as StoredNotificationAggregateMember
        return (
          stored.notificationId === input.notificationId &&
          stored.bucketOpenedAt === input.bucketOpenedAt &&
          (stored.targetId ?? "") === (input.targetId ?? "") &&
          (stored.subscriptionId ?? "") === (input.subscriptionId ?? "")
        )
      })
      .first()
    if (existing) return existing as StoredNotificationAggregateMember
    const row: StoredNotificationAggregateMember = {
      ...input,
      id: nanoid(),
      joinedAt: input.joinedAt ?? now,
      createdAt: now,
    }
    await db.notificationAggregateMembers.put(row)
    return row
  }
  if (txDb) return run()
  return db.transaction("rw", db.notificationAggregateMembers, run)
}

/** Unflushed members of one bucket — the digest-flush read. */
export async function listUnflushedMembers(
  aggregateKey: string,
  bucketOpenedAt?: number
): Promise<StoredNotificationAggregateMember[]> {
  const rows = await getDb()
    .notificationAggregateMembers.where("aggregateKey")
    .equals(aggregateKey)
    .filter(
      (m) =>
        m.flushedAt === undefined &&
        (bucketOpenedAt === undefined || m.bucketOpenedAt === bucketOpenedAt)
    )
    .toArray()
  return rows as StoredNotificationAggregateMember[]
}

/** Mark a set of members flushed — after the digest send is committed. */
export async function markMembersFlushed(
  memberIds: string[],
  flushedAt: number,
  txDb?: CogniaDB
): Promise<void> {
  const db = txDb ?? getDb()
  const run = async (): Promise<void> => {
    for (const id of memberIds) {
      const row = await db.notificationAggregateMembers.get(id)
      if (!row || row.flushedAt !== undefined) continue
      await db.notificationAggregateMembers.put({ ...row, flushedAt })
    }
  }
  if (txDb) return run()
  return db.transaction("rw", db.notificationAggregateMembers, run)
}
