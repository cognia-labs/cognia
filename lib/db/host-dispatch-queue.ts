import Dexie from "dexie"

import { getDb } from "@/lib/db/schema"
import {
  HOST_DISPATCH_MAX_RESULT_CHARS,
  HOST_DISPATCH_MAX_RESULT_CHUNKS,
  HOST_DISPATCH_RESULT_CHUNK_CHARS,
  type HostDispatchDomain,
  type HostDispatchJobRow,
  type HostDispatchStatus,
} from "@/types/placement/host-dispatch"

/**
 * Accessors for the durable host → target dispatch queue (Dexie v175).
 *
 * Semantics mirror `lib/db/mobile-outbound-queue.ts` on purpose — same
 * enqueue-once idempotency key, same exponential backoff, same explicit
 * dead-letter — because those are correct and two dialects of the same queue
 * drift. What differs is only the direction and the addressing.
 */

const DEFAULT_MAX_ATTEMPTS = 6
const BASE_BACKOFF_MS = 2_000
const MAX_BACKOFF_MS = 5 * 60_000
export const HOST_DISPATCH_LEASE_MS = 2 * 60_000
export const HOST_DISPATCH_RESULT_REDELIVERY_MS = 15_000
const DEFAULT_EXPIRES_MS = 24 * 60 * 60_000
export const HOST_DISPATCH_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60_000

const TERMINAL_HOST_DISPATCH_STATUSES = new Set<HostDispatchStatus>([
  "succeeded",
  "failed",
  "cancelled",
  "deadletter",
])

export function isTerminalHostDispatchStatus(status: HostDispatchStatus): boolean {
  return TERMINAL_HOST_DISPATCH_STATUSES.has(status)
}

export interface EnqueueHostDispatchInput {
  accountId: string
  domain: HostDispatchDomain
  targetRef: string
  kind: string
  payload: Record<string, unknown>
  /** Minted by the caller so a retry of the *caller* reuses one row. */
  idempotencyKey: string
  runId?: string
  stepId?: string
  label?: string
  maxAttempts?: number
  now?: number
  id?: string
  expiresAt?: number
}

/**
 * Exponential backoff with a ceiling.
 *
 * Deliberately deterministic: two hosts must not need to agree on a delay, and
 * a test that cannot predict the next attempt time cannot assert on it. Jitter
 * belongs to the runner's scheduling, not to the row.
 */
export function hostDispatchBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1)
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent)
}

/**
 * Enqueue, or return the row that already owns this idempotency key.
 *
 * The key is the identity of the *work*, not of the attempt, so a caller that
 * retries after a crash re-finds its row instead of dispatching twice.
 */
export async function enqueueHostDispatch(
  input: EnqueueHostDispatchInput
): Promise<HostDispatchJobRow> {
  const db = getDb()
  const now = input.now ?? Date.now()
  const existing = await db.hostDispatchQueue
    .where("idempotencyKey")
    .equals(input.idempotencyKey)
    .first()
  if (existing) return existing

  const row: HostDispatchJobRow = {
    id: input.id ?? crypto.randomUUID(),
    accountId: input.accountId,
    domain: input.domain,
    targetRef: input.targetRef,
    kind: input.kind,
    payload: input.payload,
    status: "pending",
    attempts: 0,
    maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    createdAt: now,
    updatedAt: now,
    nextAttemptAt: now,
    expiresAt: input.expiresAt ?? now + DEFAULT_EXPIRES_MS,
    idempotencyKey: input.idempotencyKey,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.stepId ? { stepId: input.stepId } : {}),
    ...(input.label ? { label: input.label } : {}),
  }
  try {
    await db.hostDispatchQueue.add(row)
    return row
  } catch (error) {
    if (!(error instanceof Dexie.ConstraintError)) throw error
    // A concurrent enqueue with the same key won the unique-index race. Its
    // row is the one that exists, and returning ours would dispatch the work
    // twice — the read above cannot prevent this on its own, which is why the
    // index carries the constraint.
    const winner = await db.hostDispatchQueue
      .where("idempotencyKey")
      .equals(input.idempotencyKey)
      .first()
    if (!winner) throw error
    return winner
  }
}

/** Fencing token proving a settlement belongs to the current active claim. */
export interface HostDispatchLeaseFence {
  leaseOwner: string
  leaseEpoch: number
}

function matchesHostDispatchLease(row: HostDispatchJobRow, lease: HostDispatchLeaseFence): boolean {
  return (
    row.status === "inflight" &&
    row.leaseOwner === lease.leaseOwner &&
    row.leaseEpoch === lease.leaseEpoch
  )
}

/** Whether a row waits for an attempt that is due. */
function isDueHostDispatch(row: HostDispatchJobRow, accountId: string, now: number): boolean {
  return row.accountId === accountId && row.status === "pending" && row.nextAttemptAt <= now
}

/**
 * The ids of the rows due for an attempt, oldest first. Nothing is claimed: a
 * caller works through them with {@link claimHostDispatch}, so a backlog is
 * read once per batch instead of once per row.
 */
export async function listDueHostDispatch(
  accountId: string,
  now: number = Date.now(),
  options: { limit?: number; jobId?: string } = {}
): Promise<string[]> {
  const { limit = 20, jobId } = options
  const db = getDb()
  if (jobId !== undefined) {
    const row = await db.hostDispatchQueue.get(jobId)
    return row && isDueHostDispatch(row, accountId, now) ? [jobId] : []
  }
  const due: Array<{ id: string; createdAt: number }> = []
  // Row by row, so the payloads of a backlog are never held together.
  await db.hostDispatchQueue
    .where("[status+nextAttemptAt]")
    .between(["pending", 0], ["pending", now], true, true)
    .each((row) => {
      if (isDueHostDispatch(row, accountId, now)) due.push({ id: row.id, createdAt: row.createdAt })
    })
  return due
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
    .slice(0, limit)
    .map((row) => row.id)
}

/** Claim one row, unless it is no longer due: another runner has it, or it is settled. */
export async function claimHostDispatch(
  id: string,
  accountId: string,
  now: number = Date.now(),
  leaseOwner: string = crypto.randomUUID(),
  leaseMs = HOST_DISPATCH_LEASE_MS
): Promise<HostDispatchJobRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row || !isDueHostDispatch(row, accountId, now)) return undefined
    const claimed: HostDispatchJobRow = {
      ...row,
      status: "inflight",
      leaseOwner,
      leaseEpoch: (row.leaseEpoch ?? 0) + 1,
      leaseExpiresAt: now + leaseMs,
      updatedAt: now,
    }
    await db.hostDispatchQueue.put(claimed)
    return claimed
  })
}

/**
 * When this account's queue next needs attention: the earliest attempt that is
 * due, or the earliest lease that runs out.
 */
export async function nextHostDispatchWakeAt(accountId: string): Promise<number | undefined> {
  const db = getDb()
  const [pending, inflight] = await Promise.all([
    // In attempt order, so this stops at the account's first row.
    db.hostDispatchQueue
      .where("[status+nextAttemptAt]")
      .between(["pending", Dexie.minKey], ["pending", Dexie.maxKey])
      .filter((row) => row.accountId === accountId)
      .first(),
    db.hostDispatchQueue.where("[accountId+status]").equals([accountId, "inflight"]).toArray(),
  ])
  const wakeAt = [
    ...(pending ? [pending.nextAttemptAt] : []),
    ...inflight.flatMap((row) => (row.leaseExpiresAt === undefined ? [] : [row.leaseExpiresAt])),
  ]
  return wakeAt.length === 0 ? undefined : Math.min(...wakeAt)
}

export async function markHostDispatchAwaitingResult(
  id: string,
  now = Date.now(),
  lease?: HostDispatchLeaseFence
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (row?.status !== "inflight") return false
    if (lease && !matchesHostDispatchLease(row, lease)) return false
    await db.hostDispatchQueue.update(id, {
      // A transport acknowledgement is not a durable result acknowledgement.
      // Re-deliver after a bounded delay; the device receipt keyed by requestId
      // deduplicates execution, while a lost result frame no longer strands work.
      status: "pending",
      nextAttemptAt: Math.min(row.expiresAt, now + HOST_DISPATCH_RESULT_REDELIVERY_MS),
      updatedAt: now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
    return true
  })
}

export async function completeHostDispatch(
  id: string,
  now = Date.now(),
  lease?: HostDispatchLeaseFence
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row || isTerminalHostDispatchStatus(row.status)) return false
    if (lease && !matchesHostDispatchLease(row, lease)) return false
    await db.hostDispatchQueue.update(id, {
      status: "succeeded",
      updatedAt: now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
    return true
  })
}

/** What the work itself came to, as its owner knows it. */
export type HostDispatchBusinessOutcome =
  { kind: "succeeded" } | { kind: "called-off"; code: string }

/**
 * Settle a row by the outcome of the work it carried, not by its delivery.
 *
 * Delivery and outcome are two verdicts. A deadline can pass here while the
 * target, which took the work in time, is still on its way to say so: success
 * then replaces `failed`, and `terminalCode`/`lastError` stay as the record
 * that delivery had been given up. Work that was called off is never handed
 * out again. Runs inside the caller's transaction when that holds this table,
 * so the owner's row and this one cannot disagree.
 */
export async function settleHostDispatchByOutcome(
  id: string,
  outcome: HostDispatchBusinessOutcome,
  now = Date.now()
): Promise<{ correctedFailure: boolean }> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row || row.status === "succeeded" || row.status === "cancelled") {
      return { correctedFailure: false }
    }
    const correctedFailure = isTerminalHostDispatchStatus(row.status)
    if (correctedFailure && outcome.kind === "called-off") return { correctedFailure: false }
    await db.hostDispatchQueue.update(id, {
      ...(outcome.kind === "succeeded"
        ? { status: "succeeded" as const }
        : { status: "cancelled" as const, terminalCode: outcome.code }),
      updatedAt: now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
    return { correctedFailure }
  })
}

/** Give a row whose delivery was given up a fresh set of attempts. False when it is not one. */
export async function requeueHostDispatch(id: string, now = Date.now()): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row || row.status === "inflight" || row.status === "succeeded") return false
    if (row.status === "cancelled" || row.expiresAt <= now) return false
    await db.hostDispatchQueue.update(id, {
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      updatedAt: now,
      terminalCode: undefined,
      lastError: undefined,
    })
    return true
  })
}

export async function cancelHostDispatch(
  id: string,
  code = "cancelled",
  now = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row || isTerminalHostDispatchStatus(row.status)) return
    await db.hostDispatchQueue.update(id, {
      status: "cancelled",
      terminalCode: code,
      updatedAt: now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
  })
}

export async function terminateHostDispatch(
  id: string,
  error: string,
  code: string,
  now = Date.now(),
  lease?: HostDispatchLeaseFence
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row || isTerminalHostDispatchStatus(row.status)) return false
    if (lease && !matchesHostDispatchLease(row, lease)) return false
    await db.hostDispatchQueue.update(id, {
      status: "failed",
      lastError: error,
      terminalCode: code,
      updatedAt: now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
    return true
  })
}

/**
 * Record a failure and decide whether it gets another attempt.
 *
 * Dead-lettering is explicit rather than a silent drop: a dispatch that has
 * genuinely run out of road is something a human has to see, and an
 * indefinitely retrying row is how a queue quietly becomes a busy loop.
 */
export async function failHostDispatch(
  id: string,
  error: string,
  now = Date.now(),
  lease?: HostDispatchLeaseFence
): Promise<HostDispatchStatus> {
  const res = await failHostDispatchFenced(id, error, now, lease)
  return res.status
}

/** Lease-fenced failure transition returning whether this caller's lease won. */
export async function failHostDispatchFenced(
  id: string,
  error: string,
  now = Date.now(),
  lease?: HostDispatchLeaseFence
): Promise<{ applied: boolean; status: HostDispatchStatus }> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row) return { applied: false, status: "failed" as HostDispatchStatus }
    if (isTerminalHostDispatchStatus(row.status)) return { applied: false, status: row.status }
    if (lease && !matchesHostDispatchLease(row, lease)) {
      return { applied: false, status: row.status }
    }
    const attempts = row.attempts + 1
    const exhausted = attempts >= row.maxAttempts
    const status: HostDispatchStatus = exhausted ? "deadletter" : "pending"
    await db.hostDispatchQueue.update(id, {
      status,
      attempts,
      lastError: error,
      updatedAt: now,
      nextAttemptAt: exhausted ? row.nextAttemptAt : now + hostDispatchBackoffMs(attempts),
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
    return { applied: true, status }
  })
}

/**
 * Return rows stranded `inflight` by a host that died mid-dispatch.
 *
 * Without this an interrupted dispatch stays `inflight` forever and is never
 * retried — the exact silent loss this queue exists to prevent.
 */
export async function recoverStrandedHostDispatch(
  accountId: string,
  now = Date.now(),
  jobId?: string
): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const stranded = await db.hostDispatchQueue
      .where("[accountId+status]")
      .equals([accountId, "inflight"])
      .filter(
        (row) =>
          (!jobId || row.id === jobId) &&
          (row.leaseExpiresAt === undefined || row.leaseExpiresAt <= now)
      )
      .toArray()
    if (stranded.length === 0) return 0
    await db.hostDispatchQueue.bulkPut(
      stranded.map((row) => ({
        ...row,
        status: "pending" as const,
        updatedAt: now,
        nextAttemptAt: now,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
      }))
    )
    return stranded.length
  })
}

export interface HostDispatchResultChunk {
  requestId: string
  seq: number
  total: number
  chunk: string
}

export type StoreHostDispatchResultOutcome =
  | { ok: true; complete: boolean }
  | { ok: false; reason: "not-found" | "wrong-target" | "malformed" | "terminal" }

/** Persist one target result chunk even when no live workflow waiter exists. */
export async function storeHostDispatchResultChunk(
  fromTargetRef: string,
  payload: HostDispatchResultChunk,
  now = Date.now()
): Promise<StoreHostDispatchResultOutcome> {
  if (
    !Number.isInteger(payload.seq) ||
    !Number.isInteger(payload.total) ||
    payload.seq < 0 ||
    payload.total < 1 ||
    payload.total > HOST_DISPATCH_MAX_RESULT_CHUNKS ||
    payload.seq >= payload.total ||
    typeof payload.chunk !== "string" ||
    payload.chunk.length > HOST_DISPATCH_RESULT_CHUNK_CHARS
  ) {
    return { ok: false, reason: "malformed" }
  }
  const db = getDb()
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(payload.requestId)
    if (!row) return { ok: false, reason: "not-found" }
    if (row.targetRef !== fromTargetRef) return { ok: false, reason: "wrong-target" }
    if (row.status === "succeeded") {
      const exactDuplicate =
        row.resultTotal === payload.total &&
        row.resultChunks?.[String(payload.seq)] === payload.chunk
      return exactDuplicate ? { ok: true, complete: true } : { ok: false, reason: "terminal" }
    }
    if (isTerminalHostDispatchStatus(row.status)) {
      return { ok: false, reason: "terminal" }
    }
    if (row.resultTotal !== undefined && row.resultTotal !== payload.total) {
      return { ok: false, reason: "malformed" }
    }
    const existingChunk = row.resultChunks?.[String(payload.seq)]
    if (existingChunk !== undefined && existingChunk !== payload.chunk) {
      return { ok: false, reason: "malformed" }
    }
    const resultChunks = { ...(row.resultChunks ?? {}), [String(payload.seq)]: payload.chunk }
    const resultChars = Object.values(resultChunks).reduce(
      (total, chunk) => total + chunk.length,
      0
    )
    if (resultChars > HOST_DISPATCH_MAX_RESULT_CHARS) {
      return { ok: false, reason: "malformed" }
    }
    const complete = Object.keys(resultChunks).length === payload.total
    const resultJson = complete
      ? Array.from({ length: payload.total }, (_, index) => resultChunks[String(index)] ?? "").join(
          ""
        )
      : undefined
    await db.hostDispatchQueue.update(row.id, {
      resultTotal: payload.total,
      resultChunks,
      ...(resultJson === undefined ? {} : { resultJson, status: "succeeded" as const }),
      updatedAt: now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
    return { ok: true, complete }
  })
}

/**
 * Record the id the target minted for this dispatch.
 *
 * Written before the row settles so a Host that dies between the target's
 * acknowledgement and its own completion still knows a remote run exists — the
 * alternative is a source that offers to cancel work the target already
 * admitted.
 */
export async function recordHostDispatchRemoteRun(
  id: string,
  remoteRunId: string,
  now = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.hostDispatchQueue, async () => {
    const row = await db.hostDispatchQueue.get(id)
    if (!row || row.remoteRunId === remoteRunId) return
    await db.hostDispatchQueue.update(id, { remoteRunId, updatedAt: now })
  })
}

export async function listHostDispatchForRun(runId: string): Promise<HostDispatchJobRow[]> {
  return getDb().hostDispatchQueue.where("runId").equals(runId).toArray()
}

/**
 * Every dispatch row addressed to one target, newest first.
 *
 * Reads the `targetRef` index rather than scanning, and returns terminal rows
 * too: the device console's question is "what has been sent here and how did it
 * go", and hiding the failures would answer only the half that never needed
 * explaining.
 *
 * `targetRef` is in the target's OWN vocabulary — a `hostRef` for a worker, a
 * `deviceId` for a paired device, a remote-host id for a handoff — so callers
 * holding a namespaced console ref must translate first.
 */
export async function listHostDispatchForTarget(
  targetRef: string,
  limit = 50
): Promise<HostDispatchJobRow[]> {
  const rows = await getDb().hostDispatchQueue.where("targetRef").equals(targetRef).toArray()
  return rows.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
}

export async function listDeadLetteredHostDispatch(
  accountId: string
): Promise<HostDispatchJobRow[]> {
  return getDb()
    .hostDispatchQueue.where("[accountId+status]")
    .equals([accountId, "deadletter"])
    .toArray()
}

/** Delete terminal dispatch payloads after the bounded recovery/diagnostic window. */
export async function pruneTerminalHostDispatch(
  now = Date.now(),
  retentionMs = HOST_DISPATCH_TERMINAL_RETENTION_MS
): Promise<number> {
  const db = getDb()
  const cutoff = now - retentionMs
  return db.transaction("rw", db.hostDispatchQueue, async () => {
    const terminalRows = await db.hostDispatchQueue
      .filter((row) => isTerminalHostDispatchStatus(row.status) && row.updatedAt <= cutoff)
      .primaryKeys()
    await db.hostDispatchQueue.bulkDelete(terminalRows)
    return terminalRows.length
  })
}
