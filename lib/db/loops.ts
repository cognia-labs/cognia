/**
 * CRUD for the `loops` and `loopEvents` tables (schema v79).
 *
 * Mirrors `lib/db/goals.ts`: the writer enforces the **session-scoped
 * uniqueness invariant** (at most one row per `sessionId` with
 * `status==="active"`), events are append-only and capped per loop, and
 * status/lifecycle smarts live in `lib/loop/runtime.ts` — this module stays
 * mechanical.
 */

import type { Loop, LoopEvent, LoopEventKind, LoopEventPayload, LoopStatus } from "@/types/loop"
import { isTerminalLoopStatus } from "@/types/loop"
import { assertLoopIterationLimit, LOOP_EXPIRY_MS, validLoopInterval } from "@/lib/loop/interval"
import type { ScheduledTask } from "@/types/scheduler"
import { captureDatabaseScope, getDb, withDbReopenRetry } from "./schema"

const EVENTS_PER_LOOP_CAP = 5000

// ─────────────────────────────────────────────────────────────────────────────
// Loop CRUD
// ─────────────────────────────────────────────────────────────────────────────

export type LoopCreateInput = Omit<Loop, "createdAt" | "updatedAt" | "endedAt">

type LoopDatabase = ReturnType<typeof getDb>

export async function prepareLoop(input: LoopCreateInput): Promise<Loop> {
  const scope = captureDatabaseScope()
  const { resolveSessionProjectId } = await import("./project-scope")
  scope.assertActive()
  const projectId = await resolveSessionProjectId(input.sessionId, input.projectId)
  scope.assertActive()
  const now = Date.now()
  return { ...input, projectId, createdAt: now, updatedAt: now }
}

async function assertActiveLoopAvailable(db: LoopDatabase, sessionId: string, id: string) {
  const active = await db.loops.where("[sessionId+status]").equals([sessionId, "active"]).first()
  if (active && active.id !== id) throw new Error("This session already has an active loop")
}

async function insertLoop(db: LoopDatabase, row: Loop) {
  if (row.status === "active") await assertActiveLoopAvailable(db, row.sessionId, row.id)
  await db.loops.add(row)
}

export async function createLoop(input: LoopCreateInput): Promise<Loop> {
  const db = getDb()
  const row = await prepareLoop(input)
  await db.transaction("rw", db.loops, () => insertLoop(db, row))
  return row
}

export async function registerLoop(db: LoopDatabase, row: Loop): Promise<void> {
  await insertLoop(db, row)
  await db.loopEvents.add({
    id: crypto.randomUUID(),
    loopId: row.id,
    kind: "loop_created",
    ts: row.createdAt,
    payload: {
      kind: "loop_created",
      mode: row.mode,
      safePrompt: row.safePrompt,
      config: row.config,
    },
  })
}

function stopIntervalLoop(loop: Loop) {
  if (!isTerminalLoopStatus(loop.status)) {
    loop.status = "stopped"
    loop.generationId = crypto.randomUUID()
    loop.endedAt = Date.now()
  }
  delete loop.scheduledTaskId
  loop.updatedAt = Date.now()
}

export async function retireIntervalLoops(db: LoopDatabase): Promise<void> {
  await db.loops
    .where("mode")
    .equals("interval")
    .filter((loop) => !!loop.scheduledTaskId || !isTerminalLoopStatus(loop.status))
    .modify(stopIntervalLoop)
}

export async function syncIntervalLoop(
  db: LoopDatabase,
  taskId: string,
  task?: ScheduledTask,
  settled = false
): Promise<string | undefined> {
  const loop = await db.loops.where("scheduledTaskId").equals(taskId).first()
  if (!loop || loop.mode !== "interval") return
  if (!task) {
    stopIntervalLoop(loop)
    await db.loops.put(loop)
    return
  }
  if (isTerminalLoopStatus(loop.status)) {
    if (task.status === "active" || task.status === "paused")
      throw new Error("A terminal loop cannot be reopened")
    return
  }
  if (
    task.payload?.sessionId !== loop.sessionId ||
    (task.projectId && task.projectId !== loop.projectId) ||
    task.trigger.type !== "interval"
  ) {
    throw new Error("An interval loop must stay with its session, workspace and interval trigger")
  }
  const expiresAt = task.endAt?.getTime()
  if (!expiresAt || expiresAt > loop.createdAt + LOOP_EXPIRY_MS)
    throw new RangeError("An interval loop must expire within seven days of creation")
  if (!validLoopInterval(task.trigger.intervalMs))
    throw new RangeError("An interval loop must run at least once before its seven-day limit")
  const timingChanged = expiresAt !== loop.expiresAt || task.trigger.intervalMs !== loop.intervalMs
  if (
    task.status === "active" &&
    (timingChanged || loop.status === "paused") &&
    (!task.nextRunAt || task.nextRunAt.getTime() >= expiresAt)
  )
    throw new RangeError("An interval loop needs a runnable slot before its deadline")
  assertLoopIterationLimit(task.config.maxRuns)
  const now = Date.now()
  const status: LoopStatus =
    task.status === "expired"
      ? task.lastTerminalReason === "max-runs-reached" || task.runCount >= task.config.maxRuns
        ? "iteration_limited"
        : "expired"
      : task.status === "disabled"
        ? "stopped"
        : task.status
  if (status === "active" && loop.status !== "active")
    await assertActiveLoopAvailable(db, loop.sessionId, loop.id)
  const patch: Partial<Loop> = { updatedAt: now, status }
  if (status !== loop.status) patch.generationId = crypto.randomUUID()
  if (isTerminalLoopStatus(status)) patch.endedAt = now
  if (settled) {
    patch.iterations = task.runCount
    patch.lastIterationAt = task.lastRunAt?.getTime()
  }
  if (task.trigger.intervalMs !== loop.intervalMs) patch.intervalMs = task.trigger.intervalMs
  if (expiresAt !== loop.expiresAt) patch.expiresAt = expiresAt
  if (task.config.maxRuns !== loop.config.maxIterations)
    patch.config = { ...loop.config, maxIterations: task.config.maxRuns }
  await db.loops.update(loop.id, patch)
  return loop.projectId
}

export async function getLoop(id: string): Promise<Loop | undefined> {
  return getDb().loops.get(id)
}

/** The single active loop for a session, or undefined (index-backed). */
export async function getActiveLoopForSession(sessionId: string): Promise<Loop | undefined> {
  return getDb().loops.where("[sessionId+status]").equals([sessionId, "active"]).first()
}

/** Same as `getActiveLoopForSession` but matches "active" OR "paused". */
export async function getOpenLoopForSession(sessionId: string): Promise<Loop | undefined> {
  const db = getDb()
  const active = await db.loops.where("[sessionId+status]").equals([sessionId, "active"]).first()
  if (active) return active
  return db.loops.where("[sessionId+status]").equals([sessionId, "paused"]).first()
}

/** Newest-first list of all loops for a session. */
export async function listLoopsBySession(sessionId: string): Promise<Loop[]> {
  return getDb().loops.where("sessionId").equals(sessionId).reverse().sortBy("createdAt")
}

/** Reverse lookup from the backing scheduler task (interval mode). */
export async function getLoopByScheduledTask(taskId: string): Promise<Loop | undefined> {
  return getDb().loops.where("scheduledTaskId").equals(taskId).first()
}

export interface LoopUpdatePatch {
  status?: LoopStatus
  iterations?: number
  tokensUsed?: number
  generationId?: string
  config?: Loop["config"]
  endedAt?: number
  scheduledTaskId?: string
  nextDelayMs?: number
  nextDelayReason?: string
  lastIterationAt?: number
  parseFailureCount?: number
}

/**
 * Apply a partial patch. Always bumps `updatedAt`; back-fills `endedAt` when
 * the patch transitions into a terminal status.
 */
export async function updateLoop(id: string, patch: LoopUpdatePatch): Promise<void> {
  const now = Date.now()
  const next: Partial<Loop> = { ...patch, updatedAt: now }
  if (patch.status && isTerminalLoopStatus(patch.status) && patch.endedAt == null) {
    next.endedAt = now
  }
  await withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.loops, async () => {
      if (patch.status === "active" || patch.status === "paused") {
        const row = await db.loops.get(id)
        if (!row) return
        if (isTerminalLoopStatus(row.status)) throw new Error("A terminal loop cannot be reopened")
        if (patch.status === "active") await assertActiveLoopAvailable(db, row.sessionId, id)
      }
      await db.loops.update(id, next)
    })
  })
}

/** Cascade-delete: the loop AND every event for it, in one transaction. */
export async function deleteLoop(id: string): Promise<void> {
  try {
    await withDbReopenRetry(() => {
      const db = getDb()
      return db.transaction("rw", db.loops, db.loopEvents, () =>
        Promise.all([db.loopEvents.where("loopId").equals(id).delete(), db.loops.delete(id)]).then(
          () => undefined
        )
      )
    })
  } catch (error) {
    const db = getDb()
    const [loop, eventCount] = await Promise.all([
      db.loops.get(id),
      db.loopEvents.where("loopId").equals(id).count(),
    ])
    if (loop || eventCount > 0) throw error
  }
}

/**
 * Cascade-delete every loop (and its events) for a session. The caller
 * (session-delete path) is responsible for tearing down any backing
 * scheduler tasks FIRST — this function only touches Dexie. Returns the
 * deleted rows so the caller can do exactly that.
 */
export async function deleteLoopsForSession(sessionId: string): Promise<Loop[]> {
  const rows = await getDb().loops.where("sessionId").equals(sessionId).toArray()
  if (rows.length === 0) return []
  const ids = rows.map((r) => r.id)
  await withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction("rw", db.loops, db.loopEvents, () =>
      Promise.all([
        db.loopEvents.where("loopId").anyOf(ids).delete(),
        db.loops.bulkDelete(ids),
      ]).then(() => undefined)
    )
  })
  return rows
}

// ─────────────────────────────────────────────────────────────────────────────
// Event log
// ─────────────────────────────────────────────────────────────────────────────

export interface AppendLoopEventInput {
  loopId: string
  kind: LoopEventKind
  payload: LoopEventPayload
  /** Pre-existing timestamp (test fixtures). Defaults to `Date.now()`. */
  ts?: number
  /** Pre-existing id (test fixtures). Defaults to a fresh UUIDv4. */
  id?: string
}

/**
 * Append a lifecycle event. Runs in a transaction together with the
 * per-loop cap-prune so heavy looping can't blow the table up.
 */
export async function appendLoopEvent(input: AppendLoopEventInput): Promise<LoopEvent> {
  const row: LoopEvent = {
    id: input.id ?? crypto.randomUUID(),
    loopId: input.loopId,
    kind: input.kind,
    ts: input.ts ?? Date.now(),
    payload: input.payload,
  }
  try {
    await withDbReopenRetry(() => {
      const currentDb = getDb()
      return currentDb.transaction("rw", currentDb.loopEvents, () =>
        // `put` keeps the retry idempotent if the first transaction committed
        // before Dexie observed the connection-close race.
        currentDb.loopEvents
          .put(row)
          .then(() => pruneEventsForLoop(input.loopId, EVENTS_PER_LOOP_CAP, currentDb))
      )
    })
  } catch (error) {
    // IndexedDB may commit the write while Dexie reports a premature commit.
    // Verify the durable postcondition before surfacing a false failure, and
    // finish the bounded-log prune that the interrupted callback may have
    // skipped.
    if (!(await getDb().loopEvents.get(row.id))) throw error
    await withDbReopenRetry(() => pruneEventsForLoop(input.loopId, EVENTS_PER_LOOP_CAP))
  }
  return row
}

/** Newest-first list of events for a loop. Capped by `limit` (default 200). */
export async function listLoopEvents(loopId: string, limit = 200): Promise<LoopEvent[]> {
  const collection = getDb()
    .loopEvents.where("[loopId+ts]")
    .between([loopId, -Infinity], [loopId, Infinity])
    .reverse()
  if (limit > 0) collection.limit(limit)
  return collection.toArray()
}

/** Prune oldest events so a loop holds at most `keep` entries. */
function pruneEventsForLoop(
  loopId: string,
  keep: number,
  db: ReturnType<typeof getDb> = getDb()
): Promise<void> {
  return db.loopEvents
    .where("loopId")
    .equals(loopId)
    .count()
    .then((total) => {
      if (total <= keep) return
      const overflow = total - keep
      return db.loopEvents
        .where("[loopId+ts]")
        .between([loopId, -Infinity], [loopId, Infinity])
        .limit(overflow)
        .primaryKeys()
        .then((oldest) =>
          oldest.length > 0
            ? db.loopEvents.bulkDelete(oldest as string[]).then(() => undefined)
            : undefined
        )
    })
}

/** Test-only escape hatch. */
export const __TESTING__ = { EVENTS_PER_LOOP_CAP, pruneEventsForLoop }
