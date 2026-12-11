"use client"

/**
 * Every Task Workspace run the execution Host's ledger holds for one
 * conversation, oldest first, with the task (workspace root) each belongs to.
 *
 * The conversation's turn records (`useSessionTurnReviews`) list the turns a
 * chat send measured. The ledger also holds runs no turn record names: a
 * teammate's, a scheduled task's, a run whose record was never written. The
 * Conversation changes tab (ADR-0267) offers those too, so nothing the ledger
 * can apply or undo is out of reach.
 *
 * Re-read whenever this renderer writes the ledger (`onTaskWorkspaceLedgerChange`)
 * and when the task-workspace event stream reports resources changed, so a run
 * that settles while the tab is open appears without a reload.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"

import { isHeadlessHost, isTauri } from "@/lib/platform/detect"
import { getRuntimeSnapshot, subscribeRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import {
  installTaskWorkspaceEventListener,
  listTaskRuns,
  listTaskWorkspaces,
  onTaskWorkspaceLedgerChange,
} from "@/lib/task-workspace/client"
import { captureTaskWorkspaceOrigin } from "@/lib/task-workspace/origin"
import type { TaskRun, TaskWorkspace, TaskWorkspaceOrigin } from "@/lib/task-workspace/types"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"

export interface SessionLedgerRun {
  run: TaskRun
  task: TaskWorkspace
  /** The Host this ledger row was listed from (F07). */
  origin?: TaskWorkspaceOrigin
}

export interface SessionLedgerRuns {
  runs: SessionLedgerRun[]
  loading: boolean
  error: string | null
  refresh: () => void
}

/** Flatten tasks and their runs into one list, oldest run first. */
export function orderSessionLedgerRuns(
  entries: ReadonlyArray<{
    task: TaskWorkspace
    runs: readonly TaskRun[]
    origin?: TaskWorkspaceOrigin
  }>
): SessionLedgerRun[] {
  return entries
    .flatMap(({ task, runs, origin }) =>
      runs.map((run) => ({ run, task, ...(origin ? { origin } : {}) }))
    )
    .sort((a, b) => a.run.createdAt - b.run.createdAt || a.run.runId.localeCompare(b.run.runId))
}

export function useSessionLedgerRuns(sessionId: string | null): SessionLedgerRuns {
  const [state, setState] = useState<{
    /** The read this answers: session, refresh and settle revision. */
    key: string | null
    runs: SessionLedgerRun[]
    error: string | null
  }>({ key: null, runs: [], error: null })
  const [epoch, setEpoch] = useState(0)
  const refresh = useCallback(() => setEpoch((value) => value + 1), [])
  // F01 + R3-P1 #3: watch active Host / companion target so switching Hosts or
  // connecting a paired client immediately re-lists. For resource events, only
  // react to events belonging to this session or to an unactivated Host-only
  // run (ignoring events owned by other local sessions to prevent N+1 storms).
  const activeHostId = useRemoteHostStore((store) => store.activeHostId)
  const companionTargetId = useSyncExternalStore(
    subscribeRuntimeSnapshot,
    () => {
      const target = getRuntimeSnapshot().target
      return target?.kind === "companion" ? target.id : ""
    },
    () => ""
  )
  const provisionalRevision = useTaskWorkspaceStore((store) => {
    const active = sessionId ? store.activeBySession[sessionId] : undefined
    return active ? (store.provisionalByRun[active.runId]?.revision ?? 0) : 0
  })
  // R2C-1: strictly monotonic per-session + unowned Host counter so an event on
  // another local session never flips this session's counter back to 0.
  const hostEventVersion = useTaskWorkspaceStore((store) =>
    sessionId ? (store.eventVersionBySession[sessionId] ?? 0) + store.unownedEventVersion : 0
  )

  useEffect(() => onTaskWorkspaceLedgerChange(refresh), [refresh])

  useEffect(() => {
    if (typeof window === "undefined") return
    const onReconnect = () => refresh()
    window.addEventListener("online", onReconnect)
    return () => window.removeEventListener("online", onReconnect)
  }, [refresh])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void installTaskWorkspaceEventListener()
      .then((next) => {
        if (disposed) next()
        else unlisten = next
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  const originScope = `${activeHostId ?? ""}:${companionTargetId}`
  const readKey = sessionId
    ? `${sessionId}:${originScope}:${epoch}:${provisionalRevision}:${hostEventVersion}`
    : null
  useEffect(() => {
    if (!sessionId || !readKey) return
    let cancelled = false
    let origin: TaskWorkspaceOrigin | undefined
    try {
      origin = captureTaskWorkspaceOrigin()
    } catch {
      origin = undefined
    }
    // On a browser shell before companion runtime target populates, local
    // transport is unavailable; pass `origin` only when remote or local Host is present.
    const explicitOrigin =
      origin && (origin.kind === "remote" || isTauri() || isHeadlessHost()) ? origin : undefined
    void (
      explicitOrigin ? listTaskWorkspaces(sessionId, explicitOrigin) : listTaskWorkspaces(sessionId)
    )
      .then(async (tasks) => {
        const entries = await Promise.all(
          tasks.map(async (task) => ({
            task,
            runs: explicitOrigin
              ? await listTaskRuns(task.taskId, explicitOrigin)
              : await listTaskRuns(task.taskId),
            // R2C-3: attach `explicitOrigin` only (never `{ kind: "local" }` on
            // browser shells without a local Host, where downstream RPCs fail).
            ...(explicitOrigin ? { origin: explicitOrigin } : {}),
          }))
        )
        if (cancelled) return
        setState({ key: readKey, runs: orderSessionLedgerRuns(entries), error: null })
      })
      .catch((reason: unknown) => {
        if (cancelled) return
        setState({
          key: readKey,
          runs: [],
          error: reason instanceof Error ? reason.message : String(reason),
        })
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, readKey])

  // A re-read keeps showing the previous answer for the same session+Host until
  // the new one lands, so the list does not blink empty on every ledger write.
  const sameSessionAndHost =
    state.key !== null && state.key.startsWith(`${sessionId}:${originScope}:`)
  return {
    runs: sameSessionAndHost ? state.runs : [],
    loading: readKey !== null && state.key !== readKey,
    error: sameSessionAndHost ? state.error : null,
    refresh,
  }
}
