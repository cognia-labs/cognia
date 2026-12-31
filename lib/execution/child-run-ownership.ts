/**
 * Who is running a child run, and what to do about one nobody runs any more
 * (ADR-0252 §3, X10).
 *
 * A child the launcher runs itself (`agent`, `external`, `twin`, a caller's
 * engine) lives in the process that launched it: when that process stops (a
 * refresh, a closed window, a crash) the engine is gone and its row would read
 * `running` forever. A child with a `backgroundTasks` entry is reconciled by
 * the outbox's owner lease (`interruptRendererBackgroundTasksOnBoot`). This
 * covers the rest.
 *
 *   - The launcher holds an ownership claim for the child from BEFORE its row
 *     is written until AFTER the row is settled (`holdChildRunOwnership`).
 *   - `reconcileOrphanedChildRuns` reads the open rows the launcher marked as
 *     its own, then asks which claims are still held, and settles every row
 *     no live process claims as `cancelled`: the work did not go wrong, its
 *     host went away. Rows first, claims second: a row in the list had its
 *     claim taken before the row existed, so a claim missing from the later
 *     snapshot was released, which only happens after the row is settled (the
 *     settle is re-checked before writing).
 *
 * The claim is a Web Lock (`navigator.locks`), which every same-origin webview
 * of the app shares and the browser releases when a process dies. A host
 * without Web Locks and without a browser window (the headless Node backend, a Node
 * test) is one process, so an in-process set is the truth there. A browser
 * without Web Locks cannot tell another window's runs from orphans and skips
 * the reconciliation rather than guess.
 *
 * A run whose external agent paused for an answer is no orphan: its process may
 * be gone, but the task waits at that agent and its pending question names it
 * (`isExternalTaskPauseInterrupt`). It stays until a person answers or stops it.
 *
 * Only rows the launcher marked (`launchedBy: "child-run"` on the opening
 * event) are touched: `execution:job:` is also the id space of outbound
 * delivery and integration action jobs, which their own queues reconcile.
 * Rows written before the marker are not reconciled (ADR-0252: no migration).
 */

import {
  isExternalTaskPauseInterrupt,
  isTerminalRunStatus,
  type ExecutionRun,
} from "@cognia/plugin-contract/types/execution/run"
import {
  hasBrowserWindow,
  hostLockManager,
  webLockClaims,
  type LockManagerLike,
  type OwnershipClaims,
} from "@/lib/locks/ownership-claims"

/** The opening-event marker of a row the launcher wrote. */
export const CHILD_RUN_LAUNCHER_MARK = "child-run"

const LOCK_PREFIX = "cognia:child-run:"

/** Who runs a child run: claims by run id. */
export type ChildRunOwnership = OwnershipClaims

/** Web Locks: shared by every same-origin webview, released when one dies. */
export function webLockOwnership(locks: LockManagerLike): ChildRunOwnership {
  return webLockClaims(locks, LOCK_PREFIX)
}

/** One process: what this process holds is everything anyone holds. */
export function inProcessOwnership(): ChildRunOwnership {
  const claims = new Map<string, number>()
  return {
    hold: async (runId) => {
      claims.set(runId, (claims.get(runId) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const left = (claims.get(runId) ?? 1) - 1
        if (left > 0) claims.set(runId, left)
        else claims.delete(runId)
      }
    },
    held: async () => new Set(claims.keys()),
  }
}

/** Claims nothing can see: a browser without Web Locks. */
function blindOwnership(): ChildRunOwnership {
  return { hold: async () => () => undefined, held: async () => null }
}

let ownership: ChildRunOwnership | undefined

function currentOwnership(): ChildRunOwnership {
  if (!ownership) {
    const locks = hostLockManager()
    ownership = locks
      ? webLockOwnership(locks)
      : hasBrowserWindow()
        ? blindOwnership()
        : inProcessOwnership()
  }
  return ownership
}

/**
 * Claim a child run for this process. Called by the launcher before the row
 * is written; the release is called after the row is settled. A claim that
 * cannot be taken (the lock manager refused) yields a no-op release: the run
 * still runs, and is simply not distinguishable from an orphan here.
 */
export async function holdChildRunOwnership(runId: string): Promise<() => void> {
  try {
    return await currentOwnership().hold(runId)
  } catch {
    return () => undefined
  }
}

/** The claims some live process holds, or `null` when this host cannot tell. */
export function heldChildRunOwnership(): Promise<ReadonlySet<string> | null> {
  return currentOwnership().held()
}

/** Whether the launcher wrote this run, so it is reconciled here and nowhere else. */
export async function isLauncherRun(runId: string): Promise<boolean> {
  const { getDb } = await import("@/lib/db/schema")
  const opening = await getDb().executionRunEvents.get(
    `execution-event:${runId}:tool-entry:${runId}`
  )
  return opening?.type === "run.started" && opening.payload?.launchedBy === CHILD_RUN_LAUNCHER_MARK
}

export interface OrphanReconcileDeps {
  /** Open rows of the kinds the launcher writes (queued, running, waiting, paused). */
  listOpenRuns(): Promise<ExecutionRun[]>
  /** True when the row's opening event carries the launcher's mark. */
  isLauncherRun(runId: string): Promise<boolean>
  /** True when a `backgroundTasks` entry delivers this child's result. */
  hasOutboxEntry(childId: string): Promise<boolean>
  /** True when the run's task waits at an external agent for a person's answer. */
  waitsAtExternalAgent(runId: string): Promise<boolean>
  /** Settle `runId` cancelled unless it settled meanwhile. */
  settleCancelled(runId: string): Promise<boolean>
  ownership?: ChildRunOwnership
}

async function defaultDeps(): Promise<OrphanReconcileDeps> {
  const [{ listExecutionRuns, runEventJournal, semanticRunEvent, getExecutionRun }, { getDb }] =
    await Promise.all([import("@/lib/db/execution-runs"), import("@/lib/db/schema")])
  return {
    listOpenRuns: () =>
      listExecutionRuns({
        kinds: ["job", "agent-turn"],
        statuses: ["queued", "running", "waiting", "paused"],
        limit: Number.MAX_SAFE_INTEGER,
      }),
    isLauncherRun,
    hasOutboxEntry: async (childId) => Boolean(await getDb().backgroundTasks.get(childId)),
    waitsAtExternalAgent: async (runId) =>
      (await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([runId, "pending"])
        .filter(isExternalTaskPauseInterrupt)
        .count()) > 0,
    settleCancelled: async (runId) => {
      const run = await getExecutionRun(runId)
      if (!run || isTerminalRunStatus(run.status)) return false
      // The launcher's own settle event id: a settle racing this one dedupes.
      await runEventJournal.append(
        runId,
        semanticRunEvent(
          "run.cancelled",
          { reason: "host_stopped" },
          { sourceEventId: `tool-entry:${runId}:finished` }
        )
      )
      return true
    },
  }
}

/**
 * Settle every open child run the launcher wrote that no live process runs.
 * Resolves the ids it settled. Safe to call on every recovery tick: a run
 * some process still holds is never touched.
 */
export async function reconcileOrphanedChildRuns(deps?: OrphanReconcileDeps): Promise<string[]> {
  const resolved = deps ?? (await defaultDeps())
  const claims = resolved.ownership ?? currentOwnership()
  // Rows first, claims second (see the module comment).
  const open = await resolved.listOpenRuns()
  if (open.length === 0) return []
  const held = await claims.held()
  if (!held) return []
  const settled: string[] = []
  for (const run of open) {
    if (held.has(run.id)) continue
    if (!(await resolved.isLauncherRun(run.id).catch(() => false))) continue
    if (await resolved.hasOutboxEntry(run.sourceId).catch(() => true)) continue
    if (await resolved.waitsAtExternalAgent(run.id).catch(() => true)) continue
    if (await resolved.settleCancelled(run.id).catch(() => false)) settled.push(run.id)
  }
  return settled
}

/** Test-only: drop the cached ownership so the next call picks it again. */
export function __resetChildRunOwnershipForTesting(next?: ChildRunOwnership): void {
  ownership = next
}
