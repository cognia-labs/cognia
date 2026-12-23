/**
 * Desktop-side tombstone store for the companion sync protocol (v61).
 *
 * V1 of `sync_pull` always returned `deleted_ids: []`, so a row deleted on
 * the desktop lingered forever on a paired phone. This module records one
 * tombstone per *genuine* user deletion (session / message / workflow /
 * character) inside the same Dexie transaction as the delete, and exposes
 * a reader the desktop sync source folds into each table's delta.
 *
 * Deliberately NOT wired into `persistMessages`' diff-based `bulkDelete`:
 * those removals are streaming churn (a placeholder row replaced mid-turn),
 * not user intent, and tombstoning them would make the phone drop live
 * messages. Only the explicit delete entry points record tombstones.
 *
 * The Dexie table (`syncTombstones: "[table+id], table, deletedAt"`) lives
 * in `lib/db/schema.ts` v61. `[table+id]` is the unique PK so re-deleting a
 * recreated id just overwrites the older tombstone; `table` and `deletedAt`
 * are indexed for the per-table read and the retention prune.
 */

import Dexie, { type PromiseExtended } from "dexie"

import { preserveGeneratedVideoRecords } from "@/lib/db/files-library-items"
import { SYNC_REVISION_CLOCK_OF } from "@/lib/db/message-sync-revision"
import { getDb } from "@/lib/db/schema"
import { uniqueIndexKeys } from "@/lib/db/unique-keys"

import { SYNC_TABLE_SOURCES } from "@/lib/data-governance/table-catalog"
import type { SyncTombstoneRow, SyncableTable } from "@/lib/sync/types"

/** Default retention for tombstone rows — pruned on boot. */
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** The top-level fields a table without an `updatedAt` index is cursored by. */
const ROW_STAMPS = [
  "updatedAt",
  "createdAt",
  "importedAt",
  "completedAt",
  "artifactCollectedAt",
  "reviewedAt",
  "lastReadAt",
  "attentionAt",
  "contextSnapshotAt",
  "lastSeenAt",
] as const

/**
 * The newest stamp among a table's rows: from its index, else from the rows,
 * which the Host's reader of that table also scans on every pull. A table
 * stamped with a revision is not scanned: paired clients page it by that, so
 * no time decides what they are sent.
 */
function newestRowStamp(
  db: ReturnType<typeof getDb>,
  table: SyncableTable
): PromiseLike<unknown> | undefined {
  const rows = db.table<Record<string, unknown>>(SYNC_TABLE_SOURCES[table])
  // Only a finished workflow run is deleted, and it finished after it started.
  const indexed = ["updatedAt", "ts", "completedAt"].find((name) => rows.schema.idxByName[name])
  if (indexed) return rows.orderBy(indexed).lastKey()
  if (rows.name in SYNC_REVISION_CLOCK_OF) return undefined
  return rows
    .toArray()
    .then((all) =>
      all.reduce(
        (newest, row) => Math.max(newest, ...ROW_STAMPS.map((name) => Number(row[name]) || 0)),
        0
      )
    )
}

/**
 * `now`, or just past everything `table` holds when the clock is not ahead of
 * it. A client's numeric cursor is the newest stamp it was sent and it asks
 * only for later ones, so a write stamped by a clock that was set back, or in
 * the millisecond already sent, would never cross.
 *
 * Reads what the caller's transaction can see of both. Chains Dexie promises,
 * because some callers' scope functions are not `async` and a native `await`
 * leaves their transaction.
 */
export function nextSyncStampInDb(
  db: ReturnType<typeof getDb>,
  table: SyncableTable,
  now: number = Date.now()
): PromiseExtended<number> {
  const tx = Dexie.currentTransaction
  const source = SYNC_TABLE_SOURCES[table]
  const readable = (name: string) => !tx || tx.db !== db || tx.storeNames.includes(name)
  const past = (newest: number, stamp: unknown) =>
    typeof stamp === "number" && Number.isFinite(stamp) ? Math.max(newest, stamp + 1) : newest
  // Both reads are requested at once, ahead of a delete the caller queues next.
  return Dexie.Promise.all([
    readable("syncTombstones")
      ? db.syncTombstones
          .where("[table+deletedAt]")
          .between([table, Dexie.minKey], [table, Dexie.maxKey])
          .lastKey()
      : undefined,
    readable(source) ? newestRowStamp(db, table) : undefined,
  ]).then(([tombstone, row]) =>
    past(past(now, (tombstone as unknown as [string, number] | undefined)?.[1]), row)
  ) as PromiseExtended<number>
}

/**
 * Record a tombstone per id for `table`. Idempotent (PK is `[table+id]`).
 * The caller's transaction must abort if deletion evidence cannot be written.
 *
 * Call it BEFORE deleting the rows: the stamp has to pass theirs, and once
 * they are gone nothing says what it was ({@link nextSyncStampInDb}).
 *
 * Pass `at` to start a cascade from a single timestamp (a session and its
 * messages); it is a lower bound, not the stamp itself.
 */
export function recordTombstones(
  table: SyncableTable,
  ids: readonly string[],
  at: number = Date.now(),
  host?: { generation: number; sequence: number },
  dbOverride?: ReturnType<typeof getDb>
): Promise<void> {
  if (ids.length === 0) return Promise.resolve()
  const db = dbOverride ?? getDb()
  return nextSyncStampInDb(db, table, at).then((deletedAt) => {
    const rows: SyncTombstoneRow[] = ids.map((id) => ({
      table,
      id,
      deletedAt,
      ...(host ? { hostGeneration: host.generation, hostSeq: host.sequence } : {}),
    }))
    return db.syncTombstones.bulkPut(rows).then(() => undefined)
  })
}

/**
 * Read every tombstone for `table` newer than `since`. Returns the deleted
 * ids and the highest `deletedAt` so the caller can fold it into the
 * delta's `next_since` watermark (the cursor advances past applied
 * tombstones, so each is sent to the phone exactly once).
 */
export async function readTombstonesSinceInDb(
  db: ReturnType<typeof getDb>,
  table: SyncableTable,
  since: number,
  until = Infinity
): Promise<{ ids: string[]; maxDeletedAt: number }> {
  const upper = Number.isFinite(until) ? until : Dexie.maxKey
  const rows = await db.syncTombstones
    .where("[table+deletedAt]")
    .between([table, since], [table, upper], false, true)
    .toArray()
  const ids: string[] = []
  let maxDeletedAt = since
  for (const row of rows) {
    if (row.deletedAt > since) {
      ids.push(row.id)
      if (row.deletedAt > maxDeletedAt) maxDeletedAt = row.deletedAt
    }
  }
  return { ids, maxDeletedAt }
}

/**
 * Baseline walks include pre-revision markers. After the baseline, the
 * monotonic revision catches even a same-millisecond deletion behind the id.
 */
export async function readTombstonesFrom(
  db: ReturnType<typeof getDb>,
  table: SyncableTable,
  from: number,
  page?: { limit: number; afterId?: string; revision?: number; includeBoundary?: boolean }
): Promise<(SyncTombstoneRow & { syncRevision?: number })[]> {
  const byRevision = page?.revision !== undefined
  const after = byRevision
    ? Dexie.maxKey
    : (page?.afterId ?? (page && !page.includeBoundary ? Dexie.maxKey : Dexie.minKey))
  const query = db.syncTombstones
    .where(byRevision ? "[table+syncRevision+id]" : "[table+deletedAt+id]")
    .between([table, page?.revision ?? from, after], [table, Infinity, Dexie.maxKey], false, true)
  return (page ? query.limit(page.limit) : query).toArray()
}

/**
 * Drop tombstones older than `retentionMs`. Called once at boot from the
 * central storage retention sweeper. Kept bounded so the table doesn't grow without
 * limit on a long-lived desktop install. A client older than that window
 * needs authoritative reconciliation. A zero cursor alone only upserts.
 */
export async function pruneTombstones(
  retentionMs: number = TOMBSTONE_RETENTION_MS,
  now: number = Date.now()
): Promise<number> {
  const db = getDb()
  let removed = 0
  try {
    // A missing parent alone is not deletion evidence: optimistic drafts and
    // partially synced histories can legitimately precede the session row.
    // Reconcile only explicit session deletions, before their evidence expires.
    let after: string | number = Dexie.minKey
    const upper = await db.syncTombstones.where("table").equals("sessions").last()
    while (upper) {
      const page: SyncTombstoneRow[] = await db.syncTombstones
        .where("[table+id]")
        .between(["sessions", after], ["sessions", upper.id], false, true)
        .limit(250)
        .toArray()
      if (page.length === 0) break
      after = page[page.length - 1].id
      removed += await db.transaction(
        "rw",
        [
          db.sessions,
          db.messages,
          db.syncTombstones,
          db.chatDrafts,
          db.sessionState,
          db.chatInputHistory,
          db.chatTurnSummaries,
          db.chatTranscriptIndexState,
          db.messageMediaRefs,
          db.messageMedia,
          db.mediaGenerationJobs,
          db.libraryItems,
        ],
        async () => {
          // Re-read markers inside the write transaction; a restore or another
          // sweeper may have changed either the marker or parent since paging.
          const markers = (
            await db.syncTombstones.bulkGet(page.map((row) => ["sessions", row.id]))
          ).filter((row): row is SyncTombstoneRow => row !== undefined)
          const ids = markers.map((row) => row.id)
          const live = new Set(await db.sessions.where("id").anyOf(ids).primaryKeys())
          const history = new Set(await uniqueIndexKeys(db.messages.where("sessionId").anyOf(ids)))
          const deleted = ids.filter((id) => !live.has(id) && !history.has(id))
          let count = 0
          const pendingMediaSessions = new Set<string>()
          if (deleted.length > 0) {
            // A generated video kept in Files keeps what its job recorded.
            await preserveGeneratedVideoRecords(db, deleted)
            const refs = await db.messageMediaRefs.where("sessionId").anyOf(deleted).toArray()
            const hashes = [...new Set(refs.map((row) => row.hash))]
            count += await db.chatDrafts.where("sessionId").anyOf(deleted).delete()
            count += await db.sessionState.where("sessionId").anyOf(deleted).delete()
            count += await db.chatInputHistory.where("sessionId").anyOf(deleted).delete()
            count += await db.chatTurnSummaries.where("sessionId").anyOf(deleted).delete()
            count += await db.chatTranscriptIndexState.where("sessionId").anyOf(deleted).count()
            await db.chatTranscriptIndexState.bulkDelete(deleted)
            count += await db.messageMediaRefs.where("sessionId").anyOf(deleted).delete()
            // Video jobs a deleted conversation started (ADR-0205).
            count += await db.mediaGenerationJobs.where("sessionId").anyOf(deleted).delete()
            if (hashes.length > 0) {
              // Use this captured database throughout the transaction, including
              // the same indexed reference re-check and media grace window as GC.
              const referenced = new Set(
                await uniqueIndexKeys(db.messageMediaRefs.where("hash").anyOf(hashes))
              )
              const expired: string[] = []
              const recent = new Set<string>()
              // Read at most one blob at a time, even if a deleted session had
              // thousands of attachments. Keep only hash metadata in memory.
              for (const hash of hashes) {
                if (referenced.has(hash)) continue
                const row = await db.messageMedia.get(hash)
                if (!row) continue
                if (now - row.createdAt >= 60_000) expired.push(hash)
                else recent.add(hash)
              }
              await db.messageMedia.bulkDelete(expired)
              count += expired.length
              // Retain a retry path for blobs still inside the upload grace
              // window; otherwise removing the marker/ref loses their candidates.
              const pendingRefs = refs.filter((row) => recent.has(row.hash))
              await db.messageMediaRefs.bulkPut(pendingRefs)
              count -= pendingRefs.length
              for (const ref of pendingRefs) pendingMediaSessions.add(ref.sessionId)
            }
          }
          const expired = markers.filter(
            (row) =>
              row.deletedAt < now - retentionMs &&
              !pendingMediaSessions.has(row.id) &&
              (live.has(row.id) || !history.has(row.id))
          )
          await db.syncTombstones.bulkDelete(expired.map((row) => [row.table, row.id]))
          return count + expired.length
        }
      )
    }
    removed += await db.syncTombstones
      .where("deletedAt")
      .below(now - retentionMs)
      .and((row) => row.table !== "sessions")
      .delete()
  } catch (error) {
    // A failed page rolls back both the cleanup and its deletion evidence.
    // Later sweeps can retry; previously committed pages remain reclaimed.
    console.warn("tombstone retention cleanup failed", error)
  }
  return removed
}
