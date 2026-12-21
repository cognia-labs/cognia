/**
 * Pure TypeScript lifecycle controller for project coordination (ADR-0204).
 *
 * Owns all runtime orchestration that previously lived inside React effects in
 * `<ProjectCoordinatorHost />`:
 * - watching worker thread turns and forwarding settled reports;
 * - reconciling each enabled coordinator once per process (redelivering
 *   staged briefs, interrupting dead turns, recovering undelivered reports);
 * - holding each coordinator live while its threads are active;
 * - syncing and restoring pull-request watchers;
 * - sweeping idle threads on a timer;
 * - flushing buffered coalesced reports cleanly on shutdown/dispose.
 *
 * Runs identically under the desktop renderer adapter, a headless host adapter,
 * or pure Node tests with zero React dependencies.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import { loggers } from "@cognia/logging"
import { coordinatorNeedsHold, sweepIdleThreads } from "./auto-resolve"
import {
  getProjectCoordinatorHostAdapter,
  type ProjectCoordinatorHostAdapter,
} from "./host-adapter"
import { getThreadPrWatch, type ThreadPrWatch } from "./pr-watch"
import { flushAllPendingThreadReports } from "./report"
import { resolveThread, resumeProjectThreads } from "./thread-runtime"
import { watchProjectThreadTurns } from "./thread-watcher"

export const COORDINATOR_HOLDER_ID = "project-runtime"
export const AUTO_RESOLVE_INTERVAL_MS = 60 * 60 * 1000
export const INITIAL_SWEEP_DELAY_MS = 60_000

/** Snapshot handed to {@link ProjectCoordinatorHostController.syncState}. */
export interface CoordinatorHostSnapshot {
  coordinatorIds: readonly string[]
  pausedCoordinators: ReadonlySet<string>
  threadsByCoordinator: ReadonlyArray<readonly [string, readonly ChatSession[]]>
  statusOf?: (sessionId: string) => ChatStatus
}

/** Injectable dependencies for {@link createProjectCoordinatorHostController}. */
export interface ProjectCoordinatorHostControllerDeps {
  adapter?: () => ProjectCoordinatorHostAdapter
  prWatch?: () => Pick<ThreadPrWatch, "sync" | "restore">
  watchTurns?: typeof watchProjectThreadTurns
  resumeThreads?: (coordinatorSessionId: string) => Promise<void>
  resolveThread?: (threadId: string) => Promise<unknown>
  flushReports?: () => Promise<void>
  now?: () => number
  setTimeoutFn?: (fn: () => void, ms: number) => unknown
  clearTimeoutFn?: (handle: unknown) => void
  setIntervalFn?: (fn: () => void, ms: number) => unknown
  clearIntervalFn?: (handle: unknown) => void
  initialSweepDelayMs?: number
  sweepIntervalMs?: number
  onWarn?: (message: string, error: unknown) => void
}

/** Runtime handle returned by {@link createProjectCoordinatorHostController}. */
export interface ProjectCoordinatorHostController {
  /** Start watching turns, restoring open PR watches, and arming idle sweeps. Idempotent. */
  start(): void
  /** Apply the latest coordinator/thread snapshot (holds, PR watch sync, one-off reconciliation). */
  syncState(snapshot: CoordinatorHostSnapshot): void
  /** Run one idle-thread auto-resolution sweep immediately. */
  runIdleSweep(): Promise<number>
  /** Flush buffered thread reports immediately (safe on unload / shutdown). */
  flushReports(): Promise<void>
  /** Tear down subscriptions, timers, PR watches, and flush pending reports. */
  dispose(): void
}

export function createProjectCoordinatorHostController(
  deps: ProjectCoordinatorHostControllerDeps = {}
): ProjectCoordinatorHostController {
  const getAdapter = deps.adapter ?? getProjectCoordinatorHostAdapter
  const getPrWatch = deps.prWatch ?? getThreadPrWatch
  const watchTurns = deps.watchTurns ?? watchProjectThreadTurns
  const resumeThreads = deps.resumeThreads ?? ((id) => resumeProjectThreads(id))
  const resolveIdleThread = deps.resolveThread ?? ((id) => resolveThread(id, "auto"))
  const flushPendingReports = deps.flushReports ?? flushAllPendingThreadReports
  const now = deps.now ?? Date.now
  const setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimeoutFn =
    deps.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms))
  const clearIntervalFn =
    deps.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  const initialSweepDelayMs = deps.initialSweepDelayMs ?? INITIAL_SWEEP_DELAY_MS
  const sweepIntervalMs = deps.sweepIntervalMs ?? AUTO_RESOLVE_INTERVAL_MS
  const warn =
    deps.onWarn ?? ((message, error) => loggers.chat.warn(message, { error: String(error) }))

  const threadsById = new Map<string, ChatSession>()
  const resumedCoordinators = new Set<string>()
  const heldCoordinators = new Set<string>()

  let started = false
  let disposed = false
  let stopWatcher: (() => void) | null = null
  let initialSweepTimer: unknown = null
  let sweepIntervalTimer: unknown = null

  const runIdleSweep = async (): Promise<number> => {
    if (disposed) return 0
    const adapter = getAdapter()
    return sweepIdleThreads([...threadsById.values()], {
      statusOf: (id) => adapter.statusOf(id),
      pendingApprovals: (id) => adapter.pendingApprovalsCount(id),
      resolve: resolveIdleThread,
      now,
    })
  }

  const flushReports = async (): Promise<void> => {
    await flushPendingReports()
  }

  const start = (): void => {
    if (started || disposed) return
    started = true
    stopWatcher = watchTurns((sessionId) => threadsById.get(sessionId))
    void getPrWatch()
      .restore()
      .catch((error) => warn("thread PR watch restore failed", error))

    const runSweep = () => {
      void runIdleSweep().catch((error) => warn("project thread sweep failed", error))
    }
    initialSweepTimer = setTimeoutFn(runSweep, initialSweepDelayMs)
    sweepIntervalTimer = setIntervalFn(runSweep, sweepIntervalMs)
  }

  const syncState = (snapshot: CoordinatorHostSnapshot): void => {
    if (disposed) return
    const adapter = getAdapter()
    const statusOf = snapshot.statusOf ?? ((id: string) => adapter.statusOf(id))

    threadsById.clear()
    for (const [, threads] of snapshot.threadsByCoordinator) {
      for (const thread of threads) threadsById.set(thread.id, thread)
    }

    for (const coordinatorId of snapshot.coordinatorIds) {
      if (resumedCoordinators.has(coordinatorId)) continue
      resumedCoordinators.add(coordinatorId)
      void resumeThreads(coordinatorId).catch((error) => {
        resumedCoordinators.delete(coordinatorId)
        warn("project thread reconciliation failed", error)
      })
    }

    const activeCoordinatorSet = new Set(snapshot.coordinatorIds)
    for (const heldId of [...heldCoordinators]) {
      if (!activeCoordinatorSet.has(heldId)) {
        adapter.releaseSessionHold(heldId, COORDINATOR_HOLDER_ID)
        heldCoordinators.delete(heldId)
      }
    }

    for (const [coordinatorId, threads] of snapshot.threadsByCoordinator) {
      if (coordinatorNeedsHold(threads, statusOf)) {
        adapter.holdSession(coordinatorId, COORDINATOR_HOLDER_ID)
        heldCoordinators.add(coordinatorId)
      } else {
        adapter.releaseSessionHold(coordinatorId, COORDINATOR_HOLDER_ID)
        heldCoordinators.delete(coordinatorId)
      }
    }

    const watched = snapshot.threadsByCoordinator
      .filter(([coordinatorId]) => !snapshot.pausedCoordinators.has(coordinatorId))
      .flatMap(([, threads]) => threads)
    void getPrWatch()
      .sync(watched)
      .catch((error) => warn("project thread PR watch sync failed", error))
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stopWatcher?.()
    stopWatcher = null
    if (initialSweepTimer !== null) {
      clearTimeoutFn(initialSweepTimer)
      initialSweepTimer = null
    }
    if (sweepIntervalTimer !== null) {
      clearIntervalFn(sweepIntervalTimer)
      sweepIntervalTimer = null
    }
    const adapter = getAdapter()
    for (const coordinatorId of heldCoordinators) {
      adapter.releaseSessionHold(coordinatorId, COORDINATOR_HOLDER_ID)
    }
    heldCoordinators.clear()
    void flushPendingReports().catch((error) => warn("project thread report flush failed", error))
    void getPrWatch()
      .sync([])
      .catch(() => undefined)
  }

  return {
    start,
    syncState,
    runIdleSweep,
    flushReports,
    dispose,
  }
}
