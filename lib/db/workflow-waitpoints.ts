import type {
  WorkflowWaitEvent,
  WorkflowWaitpoint,
  WorkflowWaitpointDecisionResult,
  WorkflowWaitpointKind,
  WorkflowWaitpointRepository,
  WorkflowWaitpointResolution,
} from "@cognia/plugin-contract/types/workflow/waitpoint"
import { getDb } from "./schema"
import {
  createNativeWorkflowWaitpoint,
  decideNativeWorkflowWaitpoint,
  getNativeWorkflowWaitpoint,
  listNativePendingWorkflowWaitpoints,
  persistNativeWorkflowWaitEvent,
  pruneNativeWorkflowWaitEvents,
} from "@/lib/workflow/runtime/tauri-bridge"
import { ACTION_REVIEW_RETENTION_DAYS, recordActionReviewReceipt } from "./action-review-receipts"

export const WORKFLOW_WAIT_EVENT_TTL_MS = 24 * 60 * 60 * 1000
const MS_PER_DAY = 24 * 60 * 60 * 1000

const listeners = new Set<(waitpoint: WorkflowWaitpoint) => void>()

function notify(waitpoint: WorkflowWaitpoint): void {
  for (const listener of listeners) listener(waitpoint)
}

function statusFor(resolution: WorkflowWaitpointResolution): WorkflowWaitpoint["status"] {
  if (resolution.outcome === "rejected") return "rejected"
  if (resolution.outcome === "timed_out") return "timed_out"
  if (resolution.outcome === "cancelled") return "cancelled"
  return "resolved"
}

function eventMatches(waitpoint: WorkflowWaitpoint, event: WorkflowWaitEvent): boolean {
  return (
    event.expiresAt > Date.now() &&
    waitpoint.kind === "event_wait" &&
    waitpoint.status === "pending" &&
    waitpoint.key === event.key &&
    (!waitpoint.correlationId || waitpoint.correlationId === event.correlationId) &&
    event.emittedAt >= waitpoint.notBefore &&
    (!event.consumedByWaitpointId || event.consumedByWaitpointId === waitpoint.id)
  )
}

async function recordWorkflowWaitpointReceipt(waitpoint: WorkflowWaitpoint): Promise<void> {
  const resolution = waitpoint.resolution
  if (
    !resolution ||
    (waitpoint.kind !== "approval" && waitpoint.kind !== "risk_gate") ||
    resolution.outcome === "event"
  ) {
    return
  }
  const outcome =
    resolution.outcome === "approved"
      ? "allow"
      : resolution.outcome === "timed_out"
        ? "expired"
        : resolution.outcome === "cancelled"
          ? "interrupted"
          : "deny"
  const authority =
    resolution.outcome === "timed_out"
      ? "timeout"
      : resolution.outcome === "cancelled"
        ? "system"
        : "human"
  const respondedBy = resolution.respondedBy
  const actor = respondedBy?.startsWith("device:")
    ? { kind: "device" as const, id: respondedBy.slice("device:".length) }
    : authority === "human"
      ? { kind: "local-user" as const, ...(respondedBy ? { label: respondedBy } : {}) }
      : undefined
  await recordActionReviewReceipt({
    contractVersion: 1,
    id: waitpoint.id,
    request: {
      contractVersion: 1,
      requestId: waitpoint.id,
      origin: {
        channel: "workflow-step",
        scope: "workflow-step",
        id: waitpoint.id,
        runId: waitpoint.runId,
        workflowId: waitpoint.workflowId,
      },
      subject: {
        kind: "workflow-step",
        ref: waitpoint.stepId,
      },
      verdict: "ask",
      verdictExplicit: false,
      tier: waitpoint.kind === "risk_gate" ? "high" : "medium",
      surfaces: [],
      requestedAt: waitpoint.createdAt,
      ...(waitpoint.expiresAt !== undefined ? { expiresAt: waitpoint.expiresAt } : {}),
    },
    decision: {
      contractVersion: 1,
      requestId: waitpoint.id,
      outcome,
      authority,
      ...(actor ? { actor } : {}),
      decidedAt: resolution.resolvedAt,
    },
    ...(outcome === "allow"
      ? {}
      : { effect: { status: "blocked", completedAt: resolution.resolvedAt } }),
    expiresAt: resolution.resolvedAt + ACTION_REVIEW_RETENTION_DAYS * MS_PER_DAY,
  })
}

/**
 * Let `waitpointId` take the event. The event is claimed before the wait is
 * decided, so no other wait can take it meanwhile, and freed again when the
 * wait turns out to be over already (the native store decides that first).
 * Returns the resolved wait, or `undefined` when the event is still free.
 */
async function deliverEvent(
  eventId: string,
  waitpointId: string
): Promise<WorkflowWaitpoint | undefined> {
  const db = getDb()
  const event = await db.transaction(
    "rw",
    db.workflowWaitpoints,
    db.workflowWaitEvents,
    async () => {
      const [waitpoint, candidate] = await Promise.all([
        db.workflowWaitpoints.get(waitpointId),
        db.workflowWaitEvents.get(eventId),
      ])
      if (!waitpoint || !candidate || !eventMatches(waitpoint, candidate)) return undefined
      const claimed: WorkflowWaitEvent = {
        ...candidate,
        consumedByWaitpointId: waitpointId,
        consumedAt: Date.now(),
      }
      await db.workflowWaitEvents.put(claimed)
      return claimed
    }
  )
  if (!event) return undefined
  const decision = await decideWorkflowWaitpoint(waitpointId, {
    outcome: "event",
    respondedBy: event.source,
    data: event.data,
    eventId,
    resolvedAt: event.emittedAt,
  })
  if (decision.ok) return decision.waitpoint
  return db.transaction("rw", db.workflowWaitpoints, db.workflowWaitEvents, async () => {
    const waitpoint = await db.workflowWaitpoints.get(waitpointId)
    // The emitter and a new wait may deliver the same event at once.
    if (waitpoint?.resolution?.eventId === eventId) return waitpoint
    const { consumedByWaitpointId: _claim, consumedAt: _at, ...free } = event
    await db.workflowWaitEvents.put(free)
    return undefined
  })
}

/** Resolve a new wait with the earliest event that was already there for it. */
async function deliverEarliestEvent(waitpoint: WorkflowWaitpoint): Promise<void> {
  const events = await getDb()
    .workflowWaitEvents.where("[key+emittedAt]")
    .between([waitpoint.key, waitpoint.notBefore], [waitpoint.key, DexieMaxKey])
    .toArray()
  for (const event of events) if (await deliverEvent(event.id, waitpoint.id)) return
}

// Dexie's public max-key sentinel is not available in every bundled build;
// this string remains above all practical millisecond timestamps in the
// compound key because the second component is numeric.
const DexieMaxKey = Number.MAX_SAFE_INTEGER

/**
 * Take over the native store's copy of a wait. One this database has already
 * settled stays settled: the native store missed that decision (its process
 * ended first, the call failed), so it is told again instead of reviving a wait
 * whose run may be over.
 */
async function adoptNative(native: WorkflowWaitpoint): Promise<WorkflowWaitpoint> {
  const { workflowWaitpoints } = getDb()
  const local = await workflowWaitpoints.get(native.id)
  if (native.status === "pending" && local?.resolution) {
    await decideNativeWorkflowWaitpoint(local.id, local.resolution)
    return local
  }
  await workflowWaitpoints.put(native)
  return native
}

export async function createWorkflowWaitpoint(
  waitpoint: WorkflowWaitpoint
): Promise<WorkflowWaitpoint> {
  const db = getDb()
  let stored = waitpoint
  await db.transaction("rw", db.workflowWaitpoints, async () => {
    const existing = await db.workflowWaitpoints.get(waitpoint.id)
    if (existing) {
      stored = existing
      return
    }
    await db.workflowWaitpoints.add(waitpoint)
  })
  const native = await createNativeWorkflowWaitpoint(stored)
  if (native) stored = await adoptNative(native)
  if (stored.kind === "event_wait" && stored.status === "pending") {
    await deliverEarliestEvent(stored)
    stored = (await db.workflowWaitpoints.get(stored.id)) ?? stored
  }
  if (stored.status !== "pending") await recordWorkflowWaitpointReceipt(stored)
  notify(stored)
  return stored
}

export async function getWorkflowWaitpoint(id: string): Promise<WorkflowWaitpoint | undefined> {
  const native = await getNativeWorkflowWaitpoint(id)
  if (native) {
    const waitpoint = await adoptNative(native)
    if (waitpoint.status !== "pending") await recordWorkflowWaitpointReceipt(waitpoint)
    return waitpoint
  }
  return getDb().workflowWaitpoints.get(id)
}

export async function listPendingWorkflowWaitpoints(
  kind?: WorkflowWaitpointKind
): Promise<WorkflowWaitpoint[]> {
  const db = getDb()
  const local = kind
    ? await db.workflowWaitpoints.where("[kind+status]").equals([kind, "pending"]).toArray()
    : await db.workflowWaitpoints.where("status").equals("pending").toArray()
  const native = await Promise.all(
    ((await listNativePendingWorkflowWaitpoints()) ?? []).map(adoptNative)
  )
  const rows = new Map(local.map((row) => [row.id, row]))
  for (const row of native) {
    if (row.status === "pending" && (!kind || row.kind === kind)) rows.set(row.id, row)
  }
  return [...rows.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/**
 * A decision (a human answer, a matched event) that arrives after the
 * waitpoint's deadline is too late: the wait has already timed out, whether or
 * not a waiter was alive to write `timed_out` yet. Only the deadline itself
 * (`timed_out`) and a cancellation may still settle such a row.
 */
export function arrivesAfterDeadline(
  waitpoint: Pick<WorkflowWaitpoint, "expiresAt">,
  resolution: Pick<WorkflowWaitpointResolution, "outcome" | "resolvedAt">
): boolean {
  return (
    waitpoint.expiresAt !== undefined &&
    resolution.outcome !== "timed_out" &&
    resolution.outcome !== "cancelled" &&
    resolution.resolvedAt > waitpoint.expiresAt
  )
}

/**
 * Transactional compare-and-set: only the first terminal decision wins, and
 * a decision made after the deadline loses to the deadline (`expired`).
 */
export async function decideWorkflowWaitpoint(
  id: string,
  resolution: WorkflowWaitpointResolution
): Promise<WorkflowWaitpointDecisionResult> {
  const db = getDb()
  const local = await db.workflowWaitpoints.get(id)
  if (local && local.status !== "pending") return { ok: false, reason: "already-decided" }
  const nativeCurrent = await getNativeWorkflowWaitpoint(id)
  if (nativeCurrent?.status !== undefined && nativeCurrent.status !== "pending") {
    await db.workflowWaitpoints.put(nativeCurrent)
    await recordWorkflowWaitpointReceipt(nativeCurrent)
    notify(nativeCurrent)
    return { ok: false, reason: "already-decided" }
  }
  if (nativeCurrent && arrivesAfterDeadline(nativeCurrent, resolution)) {
    return { ok: false, reason: "expired" }
  }
  if (nativeCurrent) {
    const nativeWon = await decideNativeWorkflowWaitpoint(id, resolution)
    if (nativeWon === false) {
      const winner = await getNativeWorkflowWaitpoint(id)
      if (winner) {
        await db.workflowWaitpoints.put(winner)
        notify(winner)
      }
      return { ok: false, reason: "already-decided" }
    }
  }
  const result = await db.transaction<WorkflowWaitpointDecisionResult>(
    "rw",
    db.workflowWaitpoints,
    async () => {
      const current = await db.workflowWaitpoints.get(id)
      if (!current) return { ok: false, reason: "not-found" }
      if (current.status !== "pending") {
        return { ok: false, reason: "already-decided" }
      }
      if (arrivesAfterDeadline(current, resolution)) return { ok: false, reason: "expired" }
      const waitpoint: WorkflowWaitpoint = {
        ...current,
        status: statusFor(resolution),
        resolution,
        updatedAt: resolution.resolvedAt,
      }
      await db.workflowWaitpoints.put(waitpoint)
      return { ok: true, waitpoint }
    }
  )
  if (result.ok && !nativeCurrent) {
    await decideNativeWorkflowWaitpoint(id, resolution)
  }
  if (result.ok) {
    await recordWorkflowWaitpointReceipt(result.waitpoint)
    notify(result.waitpoint)
  }
  return result
}

export function cancelWorkflowWaitpoint(
  id: string,
  respondedBy: string,
  resolvedAt = Date.now()
): Promise<WorkflowWaitpointDecisionResult> {
  return decideWorkflowWaitpoint(id, {
    outcome: "cancelled",
    respondedBy,
    resolvedAt,
  })
}

/**
 * End every wait of a run that is over, inside the caller's transaction on
 * `workflowWaitpoints`: nobody may answer an approval, and no event may go to a
 * wait, of a run that will not go on. Pass the rows to
 * {@link announceEndedWaitpoints} once that transaction committed.
 */
export async function cancelRunWaitpoints(
  runId: string,
  resolvedAt: number
): Promise<WorkflowWaitpoint[]> {
  const { workflowWaitpoints } = getDb()
  const pending = await workflowWaitpoints
    .where("[runId+status]")
    .equals([runId, "pending"])
    .toArray()
  const ended = pending.map((waitpoint): WorkflowWaitpoint => ({
    ...waitpoint,
    status: "cancelled",
    resolution: { outcome: "cancelled", respondedBy: RUN_ENDED, resolvedAt },
    updatedAt: resolvedAt,
  }))
  await workflowWaitpoints.bulkPut(ended)
  return ended
}

/** Who ends the waits of a run that is over. */
const RUN_ENDED = "run-ended"

/** Tell the native store, the review log and this window about ended waits. */
export async function announceEndedWaitpoints(ended: readonly WorkflowWaitpoint[]): Promise<void> {
  for (const waitpoint of ended) {
    // The row here already decides; the native copy is corrected again when it
    // is next read (see `adoptNative`).
    await decideNativeWorkflowWaitpoint(waitpoint.id, waitpoint.resolution!).catch(() => undefined)
    await recordWorkflowWaitpointReceipt(waitpoint)
    notify(waitpoint)
  }
}

export async function emitWorkflowWaitEvent(event: WorkflowWaitEvent): Promise<WorkflowWaitEvent> {
  const db = getDb()
  await persistNativeWorkflowWaitEvent(event)
  const isNew = await db.transaction("rw", db.workflowWaitEvents, async () => {
    if (await db.workflowWaitEvents.get(event.id)) return false
    await db.workflowWaitEvents.add(event)
    return true
  })
  if (isNew) {
    const waiting = await db.workflowWaitpoints
      .where("[key+status]")
      .equals([event.key, "pending"])
      .toArray()
    waiting.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    for (const { id } of waiting) if (await deliverEvent(event.id, id)) break
  }
  return (await db.workflowWaitEvents.get(event.id)) ?? event
}

export async function pruneExpiredWorkflowWaitEvents(now = Date.now()): Promise<number> {
  const table = getDb().workflowWaitEvents
  const ids = await table.where("expiresAt").belowOrEqual(now).primaryKeys()
  if (ids.length > 0) await table.bulkDelete(ids as string[])
  await pruneNativeWorkflowWaitEvents(now)
  return ids.length
}

export function subscribeWorkflowWaitpointChanges(
  listener: (waitpoint: WorkflowWaitpoint) => void
): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function createDexieWorkflowWaitpointRepository(): WorkflowWaitpointRepository {
  return {
    create: createWorkflowWaitpoint,
    get: getWorkflowWaitpoint,
    listPending: listPendingWorkflowWaitpoints,
    decide: decideWorkflowWaitpoint,
    cancel: cancelWorkflowWaitpoint,
    emit: emitWorkflowWaitEvent,
    pruneExpiredEvents: pruneExpiredWorkflowWaitEvents,
  }
}

export function createWorkflowWaitEvent(input: {
  id?: string
  key: string
  correlationId?: string
  source: string
  data?: unknown
  emittedAt?: number
}): WorkflowWaitEvent {
  const emittedAt = input.emittedAt ?? Date.now()
  return {
    id: input.id ?? `wfe_${emittedAt.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    key: input.key,
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    source: input.source,
    ...(input.data !== undefined ? { data: input.data } : {}),
    emittedAt,
    expiresAt: emittedAt + WORKFLOW_WAIT_EVENT_TTL_MS,
  }
}
