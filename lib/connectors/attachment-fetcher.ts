/**
 * Renderer-side surface over the encrypted connector attachment cache.
 *
 * Rust (`crates/cognia-connectors/src/attachments.rs`) is the authority for
 * everything that can be got wrong: the cache key, at-rest encryption, the
 * real byte count, TTL expiry, the access stamp that makes eviction a genuine
 * LRU, and deletion. This module keeps the `connectorAttachments` index that
 * the inbox UI reads, and reconciles it with what Rust actually holds.
 *
 * Three rules follow from that split, and each of them replaces a defect:
 *
 *   1. **Sizes and expiry come back from Rust.** They used to be caller hints
 *      defaulting to `sizeBytes: 0`, which made the 500 MB LRU cap
 *      unreachable — every entry summed to zero, so nothing was ever evicted.
 *   2. **Freshness is never decided here.** The old code compared `expiresAt`
 *      client-side and then called a Rust cache that had no TTL at all, so a
 *      "refresh" returned the same stale bytes it was trying to replace.
 *   3. **A Dexie row is dropped only after Rust confirms the blob is gone.**
 *      Deleting the row first is what orphaned ciphertext with no way to find
 *      it again; failures now go to `connectorCleanupJobs` for retry.
 */

import {
  connectorsAttachmentDelete,
  connectorsAttachmentEnforceBudget,
  connectorsAttachmentEvictAdapter,
  connectorsAttachmentFetch,
  connectorsAttachmentList,
  connectorsAttachmentRead,
  connectorsMatrixEncryptedMediaFetch,
  type MatrixEncryptedMediaFetchRequest,
} from "@/lib/connectors/tauri/commands"
import type { AttachmentCleanupReport, AttachmentRef } from "@/lib/connectors/tauri/commands"
import {
  enqueueCleanupJob,
  listDueCleanupJobs,
  recordCleanupFailure,
  resolveCleanupJob,
} from "@/lib/db/connector-cleanup-jobs"
import type { ConnectorAttachmentRow } from "@/lib/db/connector-types"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"

import { withNamedLock } from "@/lib/locks/named-lock"

export interface FetchAttachmentInput {
  file?: MatrixEncryptedMediaFetchRequest["file"]
  adapterId: string
  remoteRef: string
  sourceUrl: string
  /** Optional mime hint; persisted alongside the row when present. */
  mimeType?: string
  /** Optional request headers for authenticated media repositories. */
  headers?: Record<string, string>
  /**
   * Lifetime for a freshly written entry, ms. Defaults to Rust's 7 days; pass
   * `0` for "never expires, LRU only".
   */
  ttlMs?: number
}

export interface FetchAttachmentResult {
  ref: AttachmentRef
  /** True when Rust served the bytes from cache without a network fetch. */
  cached: boolean
}

/** 500 MB ceiling over the real decrypted sizes held in the envelopes. */
export const LRU_TOTAL_CAP_BYTES = 500 * 1024 * 1024

/**
 * Cache key for an attachment: hex SHA-256 of `"<adapterId>:<remoteRef>"`.
 * Must stay byte-identical to `compute_cache_key` in `attachments.rs` — it is
 * the only thing relating a Dexie row to a file on disk.
 */
export async function computeCacheKey(adapterId: string, remoteRef: string): Promise<string> {
  const data = new TextEncoder().encode(`${adapterId}:${remoteRef}`)
  const digest = await crypto.subtle.digest("SHA-256", data)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

function withAttachmentCache<T>(
  mode: "register" | "cleanup",
  action: (scope: DatabaseScopeSnapshot) => Promise<T>
): Promise<T> {
  const scope = captureDatabaseScope()
  return withNamedLock(
    "cognia:connector-attachments:" + scope.databaseName,
    async () => {
      scope.assertActive()
      return action(scope)
    },
    {
      shared: mode === "register" ? true : undefined,
      allowInProcess: typeof window === "undefined",
    }
  )
}

const pendingBudgets = new Map<number, Promise<void>>()

type AttachmentInput = Pick<FetchAttachmentInput, "adapterId" | "remoteRef" | "mimeType">

function indexedAttachment(adapterId: string, remoteRef: string) {
  return getDb()
    .connectorAttachments.where("[adapterId+remoteRef]")
    .equals([adapterId, remoteRef])
    .first()
}

async function registerAttachment(
  scope: DatabaseScopeSnapshot,
  input: AttachmentInput,
  ref: Omit<AttachmentRef, "cached" | "remoteRef">,
  existing?: ConnectorAttachmentRow
) {
  scope.assertActive()
  const db = getDb()
  const row: ConnectorAttachmentRow = {
    id: existing?.id ?? `${input.adapterId}:${input.remoteRef}`,
    adapterId: input.adapterId,
    remoteRef: input.remoteRef,
    cacheKey: ref.cacheKey,
    mimeType: input.mimeType ?? existing?.mimeType ?? "application/octet-stream",
    sizeBytes: ref.sizeBytes,
    fetchedAt: ref.createdAt,
    lastAccessedAt: ref.lastAccessedAt,
    expiresAt: ref.expiresAt,
  }
  await db.transaction("rw", db.connectorAttachments, db.connectorCleanupJobs, async () => {
    await db.connectorAttachments.put(row)
    await db.connectorCleanupJobs.delete(ref.cacheKey)
  })
}

export async function readIndexedAttachment(
  adapterId: string,
  remoteRef: string,
  maxBytes: number,
  mimeType?: string
): Promise<string | null> {
  return withAttachmentCache("register", async (scope) => {
    const bytes = await connectorsAttachmentRead(adapterId, remoteRef, maxBytes)
    scope.assertActive()
    if (bytes === null) return null
    const existing = await indexedAttachment(adapterId, remoteRef)
    if (existing?.cacheKey) return bytes

    const cacheKey = await computeCacheKey(adapterId, remoteRef)
    scope.assertActive()
    const entries = await connectorsAttachmentList()
    const entry = entries.find((candidate) => candidate.cacheKey === cacheKey)
    if (!entry) return null
    await registerAttachment(scope, { adapterId, remoteRef, mimeType }, entry, existing)
    return bytes
  })
}

/**
 * Fetch (or recover from cache) an attachment for the given adapter.
 *
 * Always delegates to Rust: it holds the only correct answer to "is this entry
 * still live?", and short-circuiting here on a locally cached row is what let
 * expired entries be served forever.
 */
export async function fetchAttachment(input: FetchAttachmentInput): Promise<FetchAttachmentResult> {
  const { scope, ref } = await withAttachmentCache("register", async (scope) => {
    const existing = await indexedAttachment(input.adapterId, input.remoteRef)

    scope.assertActive()
    const ref = input.file
      ? await connectorsMatrixEncryptedMediaFetch({
          adapterId: input.adapterId,
          remoteRef: input.remoteRef,
          sourceUrl: input.sourceUrl,
          headers: input.headers,
          file: input.file,
        })
      : await connectorsAttachmentFetch(
          input.adapterId,
          input.remoteRef,
          input.sourceUrl,
          input.headers,
          input.ttlMs
        )

    await registerAttachment(scope, input, ref, existing)
    return { scope, ref }
  })

  // Best-effort budget sweep — if it fails the row still landed, and the next
  // fetch (or the housekeeping sweep) retries it.
  scope.assertActive()
  const epoch = scope.databaseEpoch
  let sweep = pendingBudgets.get(epoch)
  if (!sweep) {
    sweep = enforceAttachmentBudget()
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => pendingBudgets.delete(epoch))
    pendingBudgets.set(epoch, sweep)
  }
  await sweep
  scope.assertActive()

  return { ref, cached: ref.cached }
}

/**
 * Enforce the cache ceiling. Rust evicts by real size and real access time and
 * tells us what it removed; the matching Dexie rows are dropped to match.
 */
export async function enforceAttachmentBudget(
  capBytes: number = LRU_TOTAL_CAP_BYTES
): Promise<AttachmentCleanupReport> {
  return withAttachmentCache("cleanup", async (scope) => {
    const report = await connectorsAttachmentEnforceBudget(capBytes)
    scope.assertActive()
    await dropRowsForDeletedKeys(scope, report.deleted)
    await ledgerFailures(scope, report)
    return report
  })
}

/**
 * Remove every cached attachment belonging to an adapter — called when its
 * instance is deleted, so its media does not outlive it.
 *
 * Rows are dropped for confirmed deletes only. Entries Rust could not match
 * (blobs migrated from the pre-envelope format carry no adapter provenance)
 * are deleted by cache key in a second pass, and anything still unconfirmed
 * goes to the cleanup ledger.
 */
export async function pruneAttachmentsForAdapter(adapterId: string): Promise<number> {
  return withAttachmentCache("cleanup", async (scope) => {
    const db = getDb()
    const rows = await db.connectorAttachments.where("adapterId").equals(adapterId).toArray()

    scope.assertActive()
    const byAdapter = await connectorsAttachmentEvictAdapter(adapterId)
    const confirmed = new Set(byAdapter.deleted)
    await ledgerFailures(scope, byAdapter, adapterId, "adapter_removed")

    // Second pass by explicit key: covers rows whose blob predates the envelope
    // format (zeroed adapter hash) and rows Rust never knew about.
    const remaining = await Promise.all(
      rows
        .filter((row) => !confirmed.has(row.cacheKey))
        .map(async (row) => ({
          row,
          cacheKey: row.cacheKey || (await computeCacheKey(row.adapterId, row.remoteRef)),
        }))
    )
    if (remaining.length > 0) {
      scope.assertActive()
      const byKey = await connectorsAttachmentDelete(remaining.map((r) => r.cacheKey))
      byKey.deleted.forEach((key) => confirmed.add(key))
      await ledgerFailures(scope, byKey, adapterId, "adapter_removed")
    }

    const deletable = rows.filter(
      (row) =>
        confirmed.has(row.cacheKey) ||
        remaining.some((r) => r.row.id === row.id && confirmed.has(r.cacheKey))
    )
    if (deletable.length > 0) {
      scope.assertActive()
      await db.connectorAttachments.bulkDelete(deletable.map((row) => row.id))
    }
    return deletable.length
  })
}

/**
 * Delete blobs Rust still holds that no `connectorAttachments` row claims.
 *
 * Orphans are the residue of every path that dropped a row without deleting
 * the file — including every such delete performed by older builds — so the
 * sweep is what actually reclaims that space.
 */
export async function reconcileOrphanedAttachments(): Promise<AttachmentCleanupReport> {
  return withAttachmentCache("cleanup", async (scope) => {
    const entries = await connectorsAttachmentList()
    scope.assertActive()
    if (!entries.length) return { deleted: [], freedBytes: 0, failed: [] }
    const known = await attachmentClaims()
    const orphans = entries.filter((entry) => !known.has(entry.cacheKey)).map((e) => e.cacheKey)
    if (orphans.length === 0) {
      return { deleted: [], freedBytes: 0, failed: [] }
    }
    scope.assertActive()
    const report = await connectorsAttachmentDelete(orphans)
    await ledgerFailures(scope, report, undefined, "orphaned")
    return report
  })
}

/**
 * Retry the cleanup ledger. Jobs whose blob is now gone are resolved; the rest
 * have their backoff extended and stay visible in diagnostics.
 */
export async function runCleanupLedger(now: number = Date.now()): Promise<{
  resolved: number
  stillFailing: number
}> {
  return withAttachmentCache("cleanup", async (scope) => {
    const due = await listDueCleanupJobs(now)
    if (due.length === 0) return { resolved: 0, stillFailing: 0 }

    scope.assertActive()
    const claims = await attachmentClaims(due.map((job) => job.id))
    const reclaimed = new Set(
      due.filter((job) => job.reason === "orphaned" && claims.has(job.id)).map((job) => job.id)
    )
    const keys = due.filter((job) => !reclaimed.has(job.id)).map((job) => job.id)
    scope.assertActive()
    const report = keys.length
      ? await connectorsAttachmentDelete(keys)
      : { deleted: [], failed: [] }
    await dropRowsForDeletedKeys(scope, report.deleted, claims)
    const deleted = new Set(report.deleted)
    const failureByKey = new Map(report.failed.map((f) => [f.cacheKey, f.error]))

    let resolved = 0
    let stillFailing = 0
    for (const job of due) {
      scope.assertActive()
      if (reclaimed.has(job.id) || deleted.has(job.id)) {
        await resolveCleanupJob(job.id)
        resolved += 1
        continue
      }
      await recordCleanupFailure(job.id, failureByKey.get(job.id) ?? "delete not confirmed", now)
      stillFailing += 1
    }
    scope.assertActive()
    return { resolved, stillFailing }
  })
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

async function attachmentClaims(cacheKeys?: string[]) {
  const table = getDb().connectorAttachments
  const rows = cacheKeys
    ? await table
        .where("cacheKey")
        .anyOf([...cacheKeys, ""])
        .toArray()
    : await table.toArray()
  const claims = new Map<string, string[]>()
  for (const row of rows) {
    const key = row.cacheKey || (await computeCacheKey(row.adapterId, row.remoteRef))
    const owners = claims.get(key)
    if (owners) owners.push(row.id)
    else claims.set(key, [row.id])
  }
  return claims
}

/** Drop the index rows whose blob Rust just confirmed gone. */
async function dropRowsForDeletedKeys(
  scope: DatabaseScopeSnapshot,
  cacheKeys: string[],
  claims?: Map<string, string[]>
): Promise<void> {
  if (cacheKeys.length === 0) return
  const index = claims ?? (await attachmentClaims(cacheKeys))
  const ids = cacheKeys.flatMap((key) => index.get(key) ?? [])
  scope.assertActive()
  if (ids.length) await getDb().connectorAttachments.bulkDelete(ids)
}

/** Push every unconfirmed delete into the retry ledger. */
async function ledgerFailures(
  scope: DatabaseScopeSnapshot,
  report: AttachmentCleanupReport,
  adapterId?: string,
  reason: ConnectorAttachmentCleanupReason = "evicted"
): Promise<void> {
  for (const failure of report.failed) {
    scope.assertActive()
    await enqueueCleanupJob({
      cacheKey: failure.cacheKey,
      adapterId: adapterId ?? "",
      reason,
      error: failure.error,
    })
  }
}

type ConnectorAttachmentCleanupReason = Parameters<typeof enqueueCleanupJob>[0]["reason"]
