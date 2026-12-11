"use client"

import { create } from "zustand"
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
  /** Monotonic counter bumped on every ingested Host resource event or run completion (F01). */
  eventVersion: number
  /** Strictly monotonic per-session resource event counters (R2C-1). */
  eventVersionBySession: Record<string, number>
  /** Monotonic counter for Host-only resource events with no local session owner (R2C-1). */
  unownedEventVersion: number
  activate: (run: ActiveTaskRun) => void
  bindTrace: (sessionId: string, traceId: string, traceSpanId: string) => void
  reconcile: (sessionId: string, resources: ResourceChange[]) => void
  reconcileRun: (runId: string, resources: ResourceChange[]) => void
  completeRun: (runId: string, finalState: TaskRun["state"], resources: ResourceChange[]) => void
  ingestEvent: (event: TaskWorkspaceResourceEvent) => void
  clear: () => void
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
      const ownedRunBySession = { ...state.ownedRunBySession }
      if (run.state === "running" || run.state === "settling") {
        ownedRunBySession[run.sessionId] = run.runId
      } else if (ownedRunBySession[run.sessionId] === run.runId) {
        delete ownedRunBySession[run.sessionId]
      }
      return {
        activeBySession: { ...state.activeBySession, [run.sessionId]: run },
        activeByRun: { ...state.activeByRun, [run.runId]: run },
        ownedRunBySession,
      }
    }),
  bindTrace: (sessionId, traceId, traceSpanId) =>
    set((state) => {
      const active = state.activeBySession[sessionId]
      if (!active) return state
      return {
        activeBySession: {
          ...state.activeBySession,
          [sessionId]: { ...active, traceId, traceSpanId },
        },
        activeByRun: {
          ...state.activeByRun,
          [active.runId]: { ...active, traceId, traceSpanId },
        },
      }
    }),
  reconcile: (sessionId, resources) =>
    set((state) => {
      const active = state.activeBySession[sessionId]
      if (!active) return state
      const provisionalByRun = { ...state.provisionalByRun }
      delete provisionalByRun[active.runId]
      const nextVersion = state.eventVersion + 1
      return {
        resourcesByTask: { ...state.resourcesByTask, [active.taskId]: resources },
        provisionalByRun,
        eventVersion: nextVersion,
        eventVersionBySession: {
          ...state.eventVersionBySession,
          [active.sessionId]: (state.eventVersionBySession[active.sessionId] ?? 0) + 1,
        },
      }
    }),
  reconcileRun: (runId, resources) =>
    set((state) => {
      const active = state.activeByRun[runId]
      if (!active) return state
      const current = state.activeBySession[active.sessionId]
      if (current?.taskId === active.taskId && current.runId !== runId) return state
      const provisionalByRun = { ...state.provisionalByRun }
      delete provisionalByRun[runId]
      const nextVersion = state.eventVersion + 1
      return {
        resourcesByTask: { ...state.resourcesByTask, [active.taskId]: resources },
        provisionalByRun,
        eventVersion: nextVersion,
        eventVersionBySession: {
          ...state.eventVersionBySession,
          [active.sessionId]: (state.eventVersionBySession[active.sessionId] ?? 0) + 1,
        },
      }
    }),
  completeRun: (runId, finalState, resources) =>
    set((state) => {
      const active = state.activeByRun[runId]
      if (!active) return state
      const provisionalByRun = { ...state.provisionalByRun }
      delete provisionalByRun[runId]
      const activeBySession = { ...state.activeBySession }
      if (activeBySession[active.sessionId]?.runId === runId) {
        activeBySession[active.sessionId] = { ...active, state: finalState }
      }
      const ownedRunBySession = { ...state.ownedRunBySession }
      if (
        finalState !== "running" &&
        finalState !== "settling" &&
        ownedRunBySession[active.sessionId] === runId
      ) {
        delete ownedRunBySession[active.sessionId]
      }
      const current = activeBySession[active.sessionId]
      const newerTaskRun = current?.taskId === active.taskId && current.runId !== runId
      const nextVersion = state.eventVersion + 1
      return {
        activeBySession,
        activeByRun: {
          ...state.activeByRun,
          [runId]: { ...active, state: finalState },
        },
        ownedRunBySession,
        resourcesByTask: newerTaskRun
          ? state.resourcesByTask
          : { ...state.resourcesByTask, [active.taskId]: resources },
        provisionalByRun,
        eventVersion: nextVersion,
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
