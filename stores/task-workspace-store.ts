"use client"

import { create } from "zustand"
import type { DatabaseScopeSnapshot } from "@/lib/db/schema"
import type {
  ResourceChange,
  TaskRun,
  TaskWorkspaceResourceEvent,
  TaskWorkspaceOrigin,
} from "@/lib/task-workspace/types"

export interface ActiveTaskRun {
  taskId: string
  runId: string
  sessionId: string
  workspaceRoot: string
  executionRoot: string
  state: TaskRun["state"]
  databaseScope?: DatabaseScopeSnapshot
  executionRunId?: string
  traceId?: string
  traceSpanId?: string
  surface?: string
  origin?: TaskWorkspaceOrigin
  /**
   * The bundle turn this run belongs to, when it came from one.
   *
   * A bundle turn owns one run per distinct physical workspace, and only the
   * last activation survives in `activeBySession`. Settling that one run would
   * leave every additional root's run `running` forever, so the settle path
   * needs the turn, not the run it happens to be holding.
   */
  bundleTurnId?: string
}

interface TaskWorkspaceStore {
  activeBySession: Record<string, ActiveTaskRun>
  activeByRun: Record<string, ActiveTaskRun>
  /** Renderer leases are independent of the resource/history presentation. */
  ownedRunBySession: Record<string, string>
  resourcesByTask: Record<string, ResourceChange[]>
  provisionalByRun: Record<string, TaskWorkspaceResourceEvent>
  /** Monotonic counter bumped on every ingested Host resource event or run completion. */
  eventVersion: number
  /** Strictly monotonic per-session resource event counters (R2C-1). */
  eventVersionBySession: Record<string, number>
  /** Monotonic counter for Host-only resource events with no local session owner (R2C-1). */
  unownedEventVersion: number
  activate: (run: ActiveTaskRun) => void
  bindTrace: (sessionId: string, traceId: string, traceSpanId: string) => void
  bindExecutionRun: (runId: string, executionRunId: string) => void
  reconcile: (sessionId: string, resources: ResourceChange[]) => void
  reconcileRun: (runId: string, resources: ResourceChange[]) => void
  completeRun: (runId: string, finalState: TaskRun["state"], resources: ResourceChange[]) => void
  ingestEvent: (event: TaskWorkspaceResourceEvent) => void
  clear: () => void
}

const MAX_RETAINED_COMPLETED_RUNS = 200

function pruneCompletedRuns(
  activeByRun: Record<string, ActiveTaskRun>,
  activeBySession: Record<string, ActiveTaskRun>
): Record<string, ActiveTaskRun> {
  const keys = Object.keys(activeByRun)
  if (keys.length <= MAX_RETAINED_COMPLETED_RUNS) return activeByRun
  const activeRunIds = new Set(Object.values(activeBySession).map((r) => r.runId))
  const next = { ...activeByRun }
  let count = keys.length
  for (const runId of keys) {
    if (count <= MAX_RETAINED_COMPLETED_RUNS) break
    const entry = next[runId]
    if (
      entry &&
      entry.state !== "running" &&
      entry.state !== "settling" &&
      !activeRunIds.has(runId)
    ) {
      delete next[runId]
      count -= 1
    }
  }
  return next
}

function updateRunBinding(state: TaskWorkspaceStore, updated: ActiveTaskRun) {
  const { sessionId, runId } = updated
  return {
    ...(state.activeBySession[sessionId]?.runId === runId && {
      activeBySession: { ...state.activeBySession, [sessionId]: updated },
    }),
    activeByRun: { ...state.activeByRun, [runId]: updated },
  }
}

function applyReconcileForRun(
  state: TaskWorkspaceStore,
  active: ActiveTaskRun,
  resources: ResourceChange[]
): Partial<TaskWorkspaceStore> {
  const hadProvisional = active.runId in state.provisionalByRun
  let provisionalByRun = state.provisionalByRun
  if (hadProvisional) {
    provisionalByRun = { ...state.provisionalByRun }
    delete provisionalByRun[active.runId]
  }
  return {
    resourcesByTask: { ...state.resourcesByTask, [active.taskId]: resources },
    ...(hadProvisional ? { provisionalByRun } : {}),
    eventVersion: state.eventVersion + 1,
    eventVersionBySession: {
      ...state.eventVersionBySession,
      [active.sessionId]: (state.eventVersionBySession[active.sessionId] ?? 0) + 1,
    },
  }
}

export const useTaskWorkspaceStore = create<TaskWorkspaceStore>((set) => ({
  activeBySession: {},
  activeByRun: {},
  ownedRunBySession: {},
  resourcesByTask: {},
  provisionalByRun: {},
  eventVersion: 0,
  eventVersionBySession: {},
  unownedEventVersion: 0,
  activate: (run) =>
    set((state) => {
      if (run.databaseScope?.isActive() === false) return state
      const isLive = run.state === "running" || run.state === "settling"
      let ownedRunBySession = state.ownedRunBySession
      if (isLive) {
        if (ownedRunBySession[run.sessionId] !== run.runId) {
          ownedRunBySession = { ...ownedRunBySession, [run.sessionId]: run.runId }
        }
      } else if (ownedRunBySession[run.sessionId] === run.runId) {
        ownedRunBySession = { ...ownedRunBySession }
        delete ownedRunBySession[run.sessionId]
      }
      const activeBySession = { ...state.activeBySession, [run.sessionId]: run }
      const activeByRun = pruneCompletedRuns(
        { ...state.activeByRun, [run.runId]: run },
        activeBySession
      )
      return {
        activeBySession,
        activeByRun,
        ...(ownedRunBySession !== state.ownedRunBySession ? { ownedRunBySession } : {}),
      }
    }),
  bindTrace: (sessionId, traceId, traceSpanId) =>
    set((state) => {
      const active = state.activeBySession[sessionId]
      if (!active || (active.traceId === traceId && active.traceSpanId === traceSpanId)) {
        return state
      }
      return updateRunBinding(state, { ...active, traceId, traceSpanId })
    }),
  bindExecutionRun: (runId, executionRunId) =>
    set((state) => {
      const active = state.activeByRun[runId]
      if (!active || active.executionRunId || active.databaseScope?.isActive() === false)
        return state
      return updateRunBinding(state, { ...active, executionRunId })
    }),
  reconcile: (sessionId, resources) =>
    set((state) => {
      const active = state.activeBySession[sessionId]
      if (!active) return state
      return applyReconcileForRun(state, active, resources)
    }),
  reconcileRun: (runId, resources) =>
    set((state) => {
      const active = state.activeByRun[runId]
      if (!active) return state
      const current = state.activeBySession[active.sessionId]
      if (current?.taskId === active.taskId && current.runId !== runId) return state
      return applyReconcileForRun(state, active, resources)
    }),
  completeRun: (runId, finalState, resources) =>
    set((state) => {
      const active = state.activeByRun[runId]
      if (!active) return state
      const hadProvisional = runId in state.provisionalByRun
      let provisionalByRun = state.provisionalByRun
      if (hadProvisional) {
        provisionalByRun = { ...state.provisionalByRun }
        delete provisionalByRun[runId]
      }
      const updatedRun: ActiveTaskRun = { ...active, state: finalState }
      const isActiveInSession = state.activeBySession[active.sessionId]?.runId === runId
      const activeBySession = isActiveInSession
        ? { ...state.activeBySession, [active.sessionId]: updatedRun }
        : state.activeBySession
      const shouldDropOwner =
        finalState !== "running" &&
        finalState !== "settling" &&
        state.ownedRunBySession[active.sessionId] === runId
      let ownedRunBySession = state.ownedRunBySession
      if (shouldDropOwner) {
        ownedRunBySession = { ...state.ownedRunBySession }
        delete ownedRunBySession[active.sessionId]
      }
      const current = activeBySession[active.sessionId]
      const newerTaskRun = current?.taskId === active.taskId && current.runId !== runId
      const activeByRun = pruneCompletedRuns(
        { ...state.activeByRun, [runId]: updatedRun },
        activeBySession
      )
      return {
        ...(isActiveInSession ? { activeBySession } : {}),
        activeByRun,
        ...(shouldDropOwner ? { ownedRunBySession } : {}),
        ...(newerTaskRun || active.databaseScope?.isActive() === false
          ? {}
          : { resourcesByTask: { ...state.resourcesByTask, [active.taskId]: resources } }),
        ...(hadProvisional ? { provisionalByRun } : {}),
        eventVersion: state.eventVersion + 1,
        eventVersionBySession: {
          ...state.eventVersionBySession,
          [active.sessionId]: (state.eventVersionBySession[active.sessionId] ?? 0) + 1,
        },
      }
    }),
  ingestEvent: (event) =>
    set((state) => {
      const previous = state.provisionalByRun[event.runId]
      if (previous && previous.revision >= event.revision) return state
      const nextVersion = state.eventVersion + 1
      const ownerSessionId = state.activeByRun[event.runId]?.sessionId
      return {
        provisionalByRun: { ...state.provisionalByRun, [event.runId]: event },
        eventVersion: nextVersion,
        ...(ownerSessionId
          ? {
              eventVersionBySession: {
                ...state.eventVersionBySession,
                [ownerSessionId]: (state.eventVersionBySession[ownerSessionId] ?? 0) + 1,
              },
            }
          : { unownedEventVersion: state.unownedEventVersion + 1 }),
      }
    }),
  clear: () =>
    set({
      activeBySession: {},
      activeByRun: {},
      ownedRunBySession: {},
      resourcesByTask: {},
      provisionalByRun: {},
      eventVersion: 0,
      eventVersionBySession: {},
      unownedEventVersion: 0,
    }),
}))
