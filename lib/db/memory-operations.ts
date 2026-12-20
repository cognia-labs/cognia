/**
 * Conditional, idempotent mutation boundary for external memory surfaces.
 *
 * `updateExternalMemory` / `forgetExternalMemory` used to read a row, check a
 * policy, and write later — three separate reads/writes a concurrent mutation
 * could interleave into, with no way for a retried request to be told apart
 * from a new one. This module owns the single Dexie transaction that now
 * performs all of:
 *
 *   1. `memoryOperations` receipt lookup — a replayed `operationId` with the
 *      same `requestHash` returns its recorded outcome; the same id with a
 *      DIFFERENT hash is refused (`idempotency_key_reused`), because an
 *      idempotency key is a promise about a request, not a slot to reuse.
 *   2. `expectedVersion` compare — the row's `version` at commit time must
 *      equal what the caller saw, or the write conflicts instead of
 *      silently losing the other writer's change.
 *   3. the memory patch + version bump + audit rows + the operation receipt —
 *      one transaction, so a crash between them cannot leave a write without
 *      its ledger entry.
 *
 * What deliberately stays OUTSIDE the transaction: PII checks, policy
 * resolution, and the best-effort vector re-sync. Those are async lookups and
 * network I/O; Dexie auto-commits a transaction the moment a non-Dexie
 * promise is awaited inside it, so the callback here receives only plain data
 * the caller already resolved.
 *
 * Only APPLIED operations get a receipt: a denied or conflicted request left
 * no side effect, so a retry evaluates fresh. (The alternative — recording
 * failures — would pin `version_conflict` onto an operation id even after the
 * caller re-read and fixed its expectation.)
 */

import type { Memory, MemoryRevisionReason } from "@cognia/plugin-contract/types/memory/memory"
import type {
  MemoryAuditAction,
  MemoryOperationRow,
  MemoryOperationResultPayload,
} from "@cognia/memory/types/governance"
import { preserveRevisionIfTextChanges } from "./memories"
import { activeDatabaseName, getDb, onActiveDatabaseChange } from "./schema"
import { registerDatabaseCacheReset } from "./database-cache-reset"

export interface MemoryOperationBinding {
  /** `TrustedMemoryCaller.principalId` — namespaces the operation id. */
  principalId: string
  /** Caller-supplied idempotency key. */
  operationId: string
  /** djb2 hash of the canonical request payload (kind + memoryId + patch). */
  requestHash: string
  kind: MemoryOperationRow["kind"]
}

export type MemoryMutationOutcome =
  | { ok: true; version: number; reviewRequired?: boolean }
  | {
      ok: false
      reason: "not_found" | "version_conflict" | "idempotency_key_reused"
      /** Row version at conflict time — lets the caller re-read and retry. */
      currentVersion?: number
    }

export interface MemoryMutationRequest {
  memoryId: string
  /** CAS guard; absent = unconditional (legacy callers, local surfaces). */
  expectedVersion?: number
  /** Absent = no idempotency tracking. */
  operation?: MemoryOperationBinding
  /**
   * Produce the row patch + audit entries. Runs INSIDE the transaction —
   * Dexie-only, no imports, no I/O. `existing` is the freshly re-read row.
   */
  apply: (existing: Memory) => {
    reviewRequired?: boolean
    patch: Partial<Memory>
    audits?: { action: MemoryAuditAction; reason: string }[]
    /**
     * Why `patch.text` replaces the stored text, for the revision snapshot
     * that preserves it. Defaults to `"external-update"` — this path serves
     * the API surfaces.
     */
    revisionReason?: MemoryRevisionReason
  }
}

/**
 * Whether a live row still matches the identity a stale caller may have read:
 * scope + namespace fields. `expectedVersion` covers the row's own changes;
 * this covers a relocation (`relocateMemoryNamespace` bumps nothing else the
 * caller could have checked) — a row moved to a namespace the policy was
 * resolved against must not be writable under the stale read.
 */
function namespaceUnchanged(
  existing: Memory,
  seen: Pick<Memory, "scope" | "projectId" | "characterId" | "agentId">
): boolean {
  return (
    existing.scope === seen.scope &&
    existing.projectId === seen.projectId &&
    existing.characterId === seen.characterId &&
    existing.agentId === seen.agentId
  )
}

export async function runMemoryMutation(
  request: MemoryMutationRequest & {
    /** The row the caller already read — used for the namespace recheck. */
    seen: Pick<Memory, "scope" | "projectId" | "characterId" | "agentId">
  }
): Promise<MemoryMutationOutcome> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.memories, db.memoryAuditEvents, db.memoryOperations],
    async () => {
      const operationKey = request.operation
        ? `${request.operation.principalId}:${request.operation.operationId}`
        : undefined
      if (request.operation && operationKey) {
        const prior = await db.memoryOperations.get(operationKey)
        if (prior) {
          if (prior.requestHash !== request.operation.requestHash) {
            return { ok: false, reason: "idempotency_key_reused" }
          }
          // A `pending` row is a `store` reservation mid-flight on the same
          // key; identical request → apply normally, our receipt replaces the
          // marker. Only a RECORDED receipt short-circuits.
          if (prior.resultCode !== MEMORY_OPERATION_PENDING) {
            return {
              ok: true,
              version: prior.resultVersion ?? 0,
              ...(prior.resultPayload?.reviewRequired ? { reviewRequired: true } : {}),
            }
          }
        }
      }

      const existing = await db.memories.get(request.memoryId)
      if (!existing) return { ok: false, reason: "not_found" }
      if (!namespaceUnchanged(existing, request.seen)) {
        // The row moved namespaces between the caller's read and this commit —
        // report it as a conflict so the caller re-reads under the new
        // namespace instead of writing through a stale authorization.
        return { ok: false, reason: "version_conflict", currentVersion: existing.version }
      }
      if (request.expectedVersion !== undefined && existing.version !== request.expectedVersion) {
        return { ok: false, reason: "version_conflict", currentVersion: existing.version }
      }

      const applied = request.apply(existing)
      const now = Date.now()
      // An empty patch is a true no-op (e.g. forgetting an already-invalidated
      // row): no version bump, no `updatedAt` stamp — the BM25 corpus cache
      // keys on `updatedAt`, so a no-op must not re-tokenise the corpus.
      const changed = Object.keys(applied.patch).length > 0
      const version = changed ? existing.version + 1 : existing.version
      if (changed) {
        // Same transaction as the replacement: the outgoing text is kept as a
        // revision snapshot, or neither write happens.
        const preserved = await preserveRevisionIfTextChanges(
          existing,
          applied.patch.text,
          applied.revisionReason ?? "external-update",
          now,
          db
        )
        await db.memories.update(request.memoryId, {
          ...applied.patch,
          ...preserved,
          version,
          updatedAt: now,
        })
      }
      for (const [index, audit] of (applied.audits ?? []).entries()) {
        await db.memoryAuditEvents.add({
          id: `mau_${request.memoryId}_${now}_${index}`,
          action: audit.action,
          memoryId: request.memoryId,
          reason: audit.reason,
          createdAt: now,
        })
      }
      if (request.operation && operationKey) {
        const receipt: MemoryOperationRow = {
          id: operationKey,
          principalId: request.operation.principalId,
          operationId: request.operation.operationId,
          kind: request.operation.kind,
          requestHash: request.operation.requestHash,
          memoryId: request.memoryId,
          resultCode: "ok",
          resultVersion: version,
          resultPayload: {
            ok: true,
            version,
            ...(applied.reviewRequired ? { reviewRequired: true } : {}),
          },
          createdAt: now,
        }
        await db.memoryOperations.put(receipt)
      }
      return { ok: true, version, ...(applied.reviewRequired ? { reviewRequired: true } : {}) }
    }
  )
}

/**
 * Canonical request hash for the idempotency ledger. `hashContent` is the
 * shared deterministic helper the ingest pipeline already uses — this is a
 * caller-bug detector (did the same operation id arrive with a different
 * request?), not a security primitive, so a cheap djb2 is the right size.
 */
export async function memoryOperationRequestHash(
  kind: MemoryOperationRow["kind"],
  payload: unknown
): Promise<string> {
  const { hashContent } = await import("@/lib/project-knowledge/ingest/ingest-file")
  return hashContent(canonicalJson({ kind, payload: payload ?? null }))
}

/**
 * Deterministic JSON: object keys sorted at every depth. Two transports
 * serializing the same logical request in different key orders must still
 * produce the same hash — `JSON.stringify` alone would split them.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
  return `{${entries.join(",")}}`
}

/**
 * Look up an operation receipt — the read-only half of idempotency, for
 * mutation paths whose apply step cannot live inside this transaction
 * (e.g. `store`, which runs the consolidator). Present the receipt, don't
 * re-run.
 */
export async function findMemoryOperation(
  principalId: string,
  operationId: string
): Promise<MemoryOperationRow | undefined> {
  return getDb().memoryOperations.get(`${principalId}:${operationId}`)
}

/**
 * Record an applied operation after a write that could not share the
 * mutation transaction. Best-effort by construction — the write is already
 * durable. The caller must retry a failed receipt write and retain its pending
 * reservation on exhaustion; a missing receipt is not permission to reapply.
 */
export async function recordMemoryOperation(row: MemoryOperationRow): Promise<void> {
  await getDb().memoryOperations.put(row)
}

/** `resultCode` marker for an operation that has been claimed but not applied. */
export const MEMORY_OPERATION_PENDING = "pending"
export const MEMORY_OPERATION_LEASE_TTL_MS = 60_000

const inFlightOperationHashes = new Map<string, string>()
const stagedAppliedReceipts = new Map<string, MemoryOperationRow>()

function scopedOperationCacheKey(key: string, dbName = activeDatabaseName()): string {
  return `${dbName}:${key}`
}

/** Test / account-switch hook: drop in-memory operation caches for one database. */
export function __resetMemoryOperationsForDatabase(dbName: string): void {
  const prefix = `${dbName}:`
  for (const cacheKey of inFlightOperationHashes.keys()) {
    if (cacheKey.startsWith(prefix)) inFlightOperationHashes.delete(cacheKey)
  }
  for (const cacheKey of stagedAppliedReceipts.keys()) {
    if (cacheKey.startsWith(prefix)) stagedAppliedReceipts.delete(cacheKey)
  }
}

if (typeof onActiveDatabaseChange === "function") {
  onActiveDatabaseChange((_nextName, prevName) => {
    __resetMemoryOperationsForDatabase(prevName)
  })
}

// A database restored under the same name (the database test fixture) fires no
// active-database change, so the caches are dropped through this reset too.
registerDatabaseCacheReset((db) => __resetMemoryOperationsForDatabase(db.name))

export function markMemoryOperationInFlight(key: string, requestHash = ""): () => void {
  const cacheKey = scopedOperationCacheKey(key)
  inFlightOperationHashes.set(cacheKey, requestHash)
  return () => {
    inFlightOperationHashes.delete(cacheKey)
  }
}

export function isMemoryOperationInFlight(key: string): boolean {
  return inFlightOperationHashes.has(scopedOperationCacheKey(key))
}

export async function withMemoryStoreTransaction<T>(apply: () => Promise<T>): Promise<T> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.memories, db.memoryEvidence, db.memoryAuditEvents, db.memoryOperations],
    () => apply()
  )
}

/**
 * Remember an applied operation's receipt in memory when `db.memoryOperations`
 * rejected the post-commit receipt write, so a retry after storage recovers can
 * persist and return the exact outcome without re-running the command.
 */
export function stageAppliedMemoryOperation(receipt: MemoryOperationRow): void {
  stagedAppliedReceipts.set(scopedOperationCacheKey(receipt.id), receipt)
}

export function clearStagedMemoryOperation(key: string): void {
  stagedAppliedReceipts.delete(scopedOperationCacheKey(key))
}

/**
 * Deterministically reconcile a non-in-flight `"pending"` reservation against
 * staged or durable `memoryAuditEvents` (`metadata.operationKey === key`).
 *
 * Returns `{ state: "recovered", receipt }` when canonical evidence proves the
 * mutation already committed (persisting the receipt into `memoryOperations`),
 * `{ state: "unapplied" }` when the caller exited/crashed before any canonical
 * write committed, or `{ state: "in_flight" }` while the original call is still
 * actively executing.
 */
export async function reconcilePendingMemoryOperation(
  binding: MemoryOperationBinding,
  options: { now?: number; leaseTtlMs?: number } = {}
): Promise<
  | { state: "recovered"; receipt: MemoryOperationRow }
  | { state: "unapplied" }
  | { state: "in_flight" }
  | { state: "conflict" }
> {
  const db = getDb()
  const key = `${binding.principalId}:${binding.operationId}`
  const cacheKey = scopedOperationCacheKey(key, db.name)
  if (inFlightOperationHashes.has(cacheKey)) {
    const activeHash = inFlightOperationHashes.get(cacheKey)
    if (activeHash && activeHash !== binding.requestHash) return { state: "conflict" }
    return { state: "in_flight" }
  }
  const prior = await db.memoryOperations.get(key)
  if (!prior) return { state: "unapplied" }
  if (prior.requestHash !== binding.requestHash) return { state: "conflict" }
  if (prior.resultCode !== MEMORY_OPERATION_PENDING) {
    stagedAppliedReceipts.delete(cacheKey)
    return { state: "recovered", receipt: prior }
  }

  const staged = stagedAppliedReceipts.get(cacheKey)
  if (staged && staged.requestHash === binding.requestHash) {
    await db.memoryOperations.put(staged)
    stagedAppliedReceipts.delete(cacheKey)
    return { state: "recovered", receipt: staged }
  }

  const audits = (await db.memoryAuditEvents.toArray()).filter(
    (event) => event.metadata?.operationKey === key
  )
  if (audits.length > 0) {
    const deleteAudits = audits.filter((event) => event.action === "deleted")
    const clearAudit = deleteAudits.find((event) => event.metadata?.cleared === true)
    const primary = audits[0]!
    const memoryId =
      clearAudit !== undefined || deleteAudits.length > 1 ? "" : (primary.memoryId ?? "")
    const reviewRequired = audits.some(
      (event) => event.reason === "external_procedural_edit_requires_review"
    )
    const piiRedacted = audits.some((event) => event.metadata?.piiRedacted === true)
    const clearedCount =
      clearAudit &&
      typeof clearAudit.metadata?.clearedCount === "number" &&
      Number.isFinite(clearAudit.metadata.clearedCount)
        ? clearAudit.metadata.clearedCount
        : deleteAudits.length
    const payload: MemoryOperationResultPayload = {
      ok: true,
      ...(memoryId ? { memoryId } : {}),
      ...(clearAudit !== undefined && binding.kind === "manage" ? { clearedCount } : {}),
      ...(reviewRequired ? { reviewRequired: true } : {}),
      ...(piiRedacted ? { piiRedacted: true } : {}),
    }
    const recovered: MemoryOperationRow = {
      id: key,
      principalId: binding.principalId,
      operationId: binding.operationId,
      kind: binding.kind,
      requestHash: binding.requestHash,
      memoryId,
      resultCode: "ok",
      resultPayload: binding.kind === "manage" ? payload : undefined,
      ...(binding.kind === "store"
        ? {
            resultStored: true,
            resultConsolidated: primary.metadata?.consolidated !== false,
            resultApplied: [
              primary.action === "conflict"
                ? "CONFLICT"
                : primary.action === "revised"
                  ? "UPDATE"
                  : "ADD",
            ],
          }
        : {}),
      createdAt: primary.createdAt,
    }
    await db.memoryOperations.put(recovered)
    return { state: "recovered", receipt: recovered }
  }

  const now = options.now ?? Date.now()
  const leaseTtlMs = options.leaseTtlMs ?? MEMORY_OPERATION_LEASE_TTL_MS
  const expiresAt = prior.leaseExpiresAt ?? prior.createdAt + leaseTtlMs
  if (expiresAt > now) return { state: "in_flight" }
  return { state: "unapplied" }
}

export type MemoryOperationReservation =
  /** We hold the key — caller proceeds to execute, then records the receipt. */
  | { state: "reserved" }
  /** A recorded receipt exists for an identical request — replay it. */
  | { state: "replay"; receipt: MemoryOperationRow }
  /** Same operation id, DIFFERENT request — refuse (caller bug). */
  | { state: "conflict" }
  /** An identical request is applying right now on another turn/tab. */
  | { state: "in_flight" }

/**
 * Atomically claim `(principalId, operationId)` for a mutation. When a prior
 * `"pending"` marker has outlived its lease AND is not in flight in this
 * process (and has already been verified unapplied by the caller), `allowReclaim`
 * re-acquires the key atomically instead of stranding retries for 30 days.
 */
export async function reserveMemoryOperation(
  binding: MemoryOperationBinding,
  options: { now?: number; leaseTtlMs?: number; allowReclaim?: boolean } = {}
): Promise<MemoryOperationReservation> {
  const db = getDb()
  const key = `${binding.principalId}:${binding.operationId}`
  const cacheKey = scopedOperationCacheKey(key, db.name)
  if (inFlightOperationHashes.has(cacheKey)) {
    const activeHash = inFlightOperationHashes.get(cacheKey)
    if (activeHash && activeHash !== binding.requestHash) return { state: "conflict" }
    return { state: "in_flight" }
  }
  const now = options.now ?? Date.now()
  const leaseTtlMs = options.leaseTtlMs ?? MEMORY_OPERATION_LEASE_TTL_MS
  return db.transaction("rw", db.memoryOperations, async () => {
    const prior = await db.memoryOperations.get(key)
    if (prior) {
      if (prior.requestHash !== binding.requestHash) return { state: "conflict" }
      if (prior.resultCode === MEMORY_OPERATION_PENDING) {
        const expired = (prior.leaseExpiresAt ?? prior.createdAt + leaseTtlMs) <= now
        if (!options.allowReclaim || !expired || inFlightOperationHashes.has(cacheKey)) {
          return { state: "in_flight" }
        }
      } else {
        return { state: "replay", receipt: prior }
      }
    }
    await db.memoryOperations.put({
      id: key,
      principalId: binding.principalId,
      operationId: binding.operationId,
      kind: binding.kind,
      requestHash: binding.requestHash,
      memoryId: "",
      resultCode: MEMORY_OPERATION_PENDING,
      leaseExpiresAt: now + leaseTtlMs,
      createdAt: now,
    })
    return { state: "reserved" }
  })
}

/**
 * Release a reservation the caller never turned into a receipt — a denied or
 * failed store leaves no side effect, so its key must free up for a corrected
 * retry. Deletes only while the row is still OUR pending marker (same hash):
 * a row that became a receipt, or belongs to a different request, stays.
 */
export async function releaseMemoryOperation(
  principalId: string,
  operationId: string,
  requestHash: string
): Promise<void> {
  const db = getDb()
  const key = `${principalId}:${operationId}`
  await db.transaction("rw", db.memoryOperations, async () => {
    const row = await db.memoryOperations.get(key)
    if (row?.resultCode === MEMORY_OPERATION_PENDING && row.requestHash === requestHash) {
      await db.memoryOperations.delete(key)
    }
  })
}

/**
 * Wait for an `in_flight` operation to settle into a receipt. Returns the
 * recorded row, or `undefined` on timeout — the caller then proceeds with its
 * own execution (the consolidator dedupes identical text, so the degraded
 * path is a NOOP/UPDATE, not a duplicate row).
 *
 * A DISAPPEARED row exits immediately: this function is only reached after
 * `reserveMemoryOperation` observed a pending marker, so a missing row means
 * `releaseMemoryOperation` freed it — the other writer failed and its key is
 * already free. Waiting out the timeout would only delay the retry.
 */
export async function awaitMemoryOperation(
  principalId: string,
  operationId: string,
  options: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<MemoryOperationRow | undefined> {
  const timeoutMs = options.timeoutMs ?? 5_000
  const key = `${principalId}:${operationId}`
  if (timeoutMs <= 0 && inFlightOperationHashes.has(scopedOperationCacheKey(key))) return undefined
  const intervalMs = options.intervalMs ?? 100
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const row = await findMemoryOperation(principalId, operationId)
    if (row && row.resultCode !== MEMORY_OPERATION_PENDING) return row
    if (!row) return undefined
    if (Date.now() >= deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** Explicit projection keeps future command text/metadata out of durable receipts. */
export function memoryOperationResultPayload(
  result: MemoryOperationResultPayload
): MemoryOperationResultPayload {
  const payload: MemoryOperationResultPayload = { ok: true }
  if (result.memoryId !== undefined) payload.memoryId = result.memoryId
  for (const field of ["version", "clearedCount"] as const) {
    const value = result[field]
    if (value !== undefined) {
      if (!Number.isFinite(value)) throw new Error(`Invalid memory receipt field: ${field}`)
      payload[field] = value
    }
  }
  for (const field of ["reviewRequired", "piiRedacted"] as const) {
    if (result[field] !== undefined) payload[field] = result[field]
  }
  return payload
}
