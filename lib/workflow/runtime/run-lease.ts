/**
 * Run execution lease (ADR 0061 P4).
 *
 * Exactly one executor process may drive a run. Before the first step,
 * `runWorkflow` claims the run's lease; while the run is live a heartbeat
 * renews it (and watches for cross-executor cancel requests); every
 * terminal path releases it. A second process arriving at the same runId —
 * a crash-resume race between the desktop webview and a future cloud
 * brain, or a double resume after a fast reload — finds a live lease it
 * doesn't own and backs off instead of double-executing.
 *
 * The lease lives on the `workflowRuns` row (additive, non-indexed) so it
 * travels with whatever store hosts the run. Claims go through one Dexie
 * `rw` transaction, which serialises racing claimants.
 */

import { getDb, withDbReopenRetry } from "@/lib/db/schema"
import type {
  WorkflowRunLease,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"])

/** Default lease TTL. Heartbeats renew at TTL/3, so a dead executor's
 *  lease frees ~30 s after its last beat. */
export const DEFAULT_LEASE_TTL_MS = 30_000

let executorId: string | null = null

/**
 * Stable per-process executor identity. A reload mints a new id — correct,
 * because the old process's lease simply expires.
 */
export function getExecutorId(): string {
  if (executorId === null) {
    executorId = "exec_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10)
  }
  return executorId
}

export type ClaimOutcome = "claimed" | "held" | "not-found" | "terminal"

export type ClaimFenceResult =
  | { outcome: "claimed"; lease: WorkflowRunLease; attempt: number; firstStart: boolean }
  | { outcome: "terminal"; row: WorkflowRunRow }
  | { outcome: "held" | "not-found" }

/**
 * Thrown (and used as an AbortSignal reason) when another executor takes over
 * a run's execution lease. Waitpoints distinguish this from a run cancellation
 * so the old executor detaches without cancelling approvals still needed by
 * the new owner (ADV-02).
 */
export class WorkflowLeaseLostError extends Error {
  readonly retryable = false

  constructor(message = "Workflow run lease was taken over by another executor") {
    super(message)
    this.name = "WorkflowLeaseLostError"
  }
}

export function isLeaseLostError(value: unknown): value is WorkflowLeaseLostError {
  return (
    value instanceof WorkflowLeaseLostError ||
    (value instanceof Error && value.name === "WorkflowLeaseLostError")
  )
}

export function matchesLeaseFence(
  lease: WorkflowRunLease | undefined,
  expected: { ownerId: string; claimedAt?: number }
): boolean {
  return Boolean(
    lease &&
    lease.ownerId === expected.ownerId &&
    (expected.claimedAt === undefined || lease.claimedAt === expected.claimedAt)
  )
}

function isLive(lease: WorkflowRunLease | undefined, nowMs: number): lease is WorkflowRunLease {
  return Boolean(lease && lease.expiresAt > nowMs)
}

/**
 * Claim (or re-claim) the run's lease and return the exact lease fence stamped
 * on the row. Taking over an unleased or expired row always advances
 * `claimedAt` monotonically so stale executors cannot match a newer claim even
 * within the same millisecond or same process.
 */
export async function claimRunLeaseFence(
  runId: string,
  opts: { ownerId?: string; ttlMs?: number; nowMs?: number } = {}
): Promise<ClaimFenceResult> {
  const ownerId = opts.ownerId ?? getExecutorId()
  const ttlMs = opts.ttlMs ?? DEFAULT_LEASE_TTL_MS
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.workflowRuns, () =>
      db.workflowRuns.get(runId).then((row) => {
        if (!row) return { outcome: "not-found" as const }
        // Never stamp a fresh lease onto a terminal run row (WT-01, WT-02).
        if (TERMINAL_RUN_STATUSES.has(row.status)) {
          return { outcome: "terminal" as const, row }
        }
        const now = opts.nowMs ?? Date.now()
        const existingLease = row.lease
        const live = isLive(existingLease, now)
        if (live && existingLease && existingLease.ownerId !== ownerId) {
          return { outcome: "held" as const }
        }
        const claimedAt =
          live && existingLease && existingLease.ownerId === ownerId
            ? existingLease.claimedAt
            : Math.max(now, (existingLease?.claimedAt ?? 0) + 1)
        const lease: WorkflowRunLease = {
          ownerId,
          claimedAt,
          expiresAt: now + ttlMs,
        }
        const priorAttempts = row.attempt ?? 0
        const attempt = priorAttempts + 1
        return db.workflowRuns.update(runId, { lease, attempt }).then(() => ({
          outcome: "claimed" as const,
          lease,
          attempt,
          firstStart: priorAttempts === 0,
        }))
      })
    )
  })
}

/**
 * Claim (or re-claim) the run's lease. Succeeds when the row has no lease,
 * a stale lease, or a lease this process already owns.
 */
export async function claimRunLease(
  runId: string,
  opts: { ownerId?: string; ttlMs?: number; nowMs?: number } = {}
): Promise<ClaimOutcome> {
  const result = await claimRunLeaseFence(runId, opts)
  return result.outcome
}

/** Renew if (and only if) this owner/fence still holds the lease. */
export async function renewRunLease(
  runId: string,
  opts: { ownerId?: string; claimedAt?: number; ttlMs?: number; nowMs?: number } = {}
): Promise<boolean> {
  const ownerId = opts.ownerId ?? getExecutorId()
  const ttlMs = opts.ttlMs ?? DEFAULT_LEASE_TTL_MS
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.workflowRuns, () =>
      db.workflowRuns.get(runId).then((row) => {
        if (!matchesLeaseFence(row?.lease, { ownerId, claimedAt: opts.claimedAt })) return false
        const now = opts.nowMs ?? Date.now()
        return db.workflowRuns
          .update(runId, {
            lease: { ...row!.lease!, expiresAt: now + ttlMs },
          })
          .then(() => true)
      })
    )
  })
}

/** Drop the lease if this owner (and optional fence generation) holds it. Idempotent. */
export async function releaseRunLease(
  runId: string,
  ownerId: string = getExecutorId(),
  claimedAt?: number
): Promise<void> {
  await withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.workflowRuns, () =>
      db.workflowRuns.get(runId).then((row) => {
        if (!matchesLeaseFence(row?.lease, { ownerId, claimedAt })) return
        // Dexie `update` silently ignores `undefined` — use `modify` to delete.
        return db.workflowRuns
          .where("id")
          .equals(runId)
          .modify((candidate) => {
            if (matchesLeaseFence(candidate.lease, { ownerId, claimedAt })) {
              delete candidate.lease
            }
          })
          .then(() => undefined)
      })
    )
  })
}

const heartbeats = new Map<string, ReturnType<typeof setInterval>>()

/**
 * Runs this process is currently driving.
 *
 * The heartbeat map already IS that set — a lease is only renewed while its
 * executor is alive — so shutdown can release exactly what it holds instead of
 * scanning every running row and guessing which ones were ours.
 */
export function heldRunIds(): string[] {
  return [...heartbeats.keys()]
}

/**
 * Keep the lease fresh while the run executes, and observe cross-executor
 * cancel requests (`cancelRequestedAt` stamped by a surface that couldn't
 * abort locally). Returns a stop function; also registered per runId so
 * `stopLeaseHeartbeat` can tear it down from the release path.
 */
export function startLeaseHeartbeat(
  runId: string,
  opts: {
    ownerId?: string
    claimedAt?: number
    ttlMs?: number
    onCancelRequested?: () => void
    /**
     * Called once when a renewal finds the lease held by someone else (or
     * gone): another executor took the run over, so this one must stop
     * driving it. The heartbeat stops itself before calling.
     */
    onLeaseLost?: () => void
  } = {}
): () => void {
  const ownerId = opts.ownerId ?? getExecutorId()
  const claimedAt = opts.claimedAt
  const ttlMs = opts.ttlMs ?? DEFAULT_LEASE_TTL_MS
  stopLeaseHeartbeat(runId)
  let inFlight = false
  const handle = setInterval(
    () => {
      if (inFlight || heartbeats.get(runId) !== handle) return
      inFlight = true
      void (async () => {
        try {
          const renewed = await renewRunLease(runId, { ownerId, claimedAt, ttlMs })
          if (heartbeats.get(runId) !== handle) return
          if (!renewed) {
            stopLeaseHeartbeat(runId)
            opts.onLeaseLost?.()
            return
          }
          const row = await getDb().workflowRuns.get(runId)
          if (heartbeats.get(runId) !== handle) return
          if (row?.cancelRequestedAt !== undefined) {
            opts.onCancelRequested?.()
          }
        } catch {
          // Best-effort — a missed beat (I/O error) just shortens the lease;
          // only a renewal that positively finds another owner is a loss.
        } finally {
          inFlight = false
        }
      })()
    },
    Math.max(1_000, Math.floor(ttlMs / 3))
  )
  heartbeats.set(runId, handle)
  return () => {
    if (heartbeats.get(runId) === handle) stopLeaseHeartbeat(runId)
  }
}

export function stopLeaseHeartbeat(runId: string): void {
  const handle = heartbeats.get(runId)
  if (handle !== undefined) {
    clearInterval(handle)
    heartbeats.delete(runId)
  }
}

/** Test-only — reset process identity + heartbeats. */
export function __resetRunLeaseForTesting(): void {
  executorId = null
  for (const handle of heartbeats.values()) clearInterval(handle)
  heartbeats.clear()
}
