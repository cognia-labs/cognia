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

import { useCallback, useEffect, useState } from "react"

import {
  installTaskWorkspaceEventListener,
  listTaskRuns,
  listTaskWorkspaces,
  onTaskWorkspaceLedgerChange,
} from "@/lib/task-workspace/client"
import { captureTaskWorkspaceOrigin } from "@/lib/task-workspace/origin"
import type { TaskRun, TaskWorkspace, TaskWorkspaceOrigin } from "@/lib/task-workspace/types"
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
  // F01: watch both the active run's provisional revision AND the store's
  // global `eventVersion`, so Host-only runs without local activation still
  // refresh the ledger list as soon as the Host publishes resource events.
  const provisionalRevision = useTaskWorkspaceStore((store) => {
    const active = sessionId ? store.activeBySession[sessionId] : undefined
    return active ? (store.provisionalByRun[active.runId]?.revision ?? 0) : 0
  })
  const eventVersion = useTaskWorkspaceStore((store) => store.eventVersion)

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

  const readKey = sessionId ? `${sessionId}:${epoch}:${provisionalRevision}:${eventVersion}` : null
  useEffect(() => {
    if (!sessionId || !readKey) return
    let cancelled = false
    let origin: TaskWorkspaceOrigin | undefined
    try {
      origin = captureTaskWorkspaceOrigin()
    } catch {
      origin = undefined
    }
    void listTaskWorkspaces(sessionId, origin)
      .then(async (tasks) => {
        const entries = await Promise.all(
          tasks.map(async (task) => ({
            task,
            runs: await listTaskRuns(task.taskId, origin),
            ...(origin ? { origin } : {}),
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

  // A re-read keeps showing the previous answer for the same session until the
  // new one lands, so the list does not blink empty on every ledger write.
  const sameSession = state.key !== null && state.key.startsWith(`${sessionId}:`)
  return {
    runs: sameSession ? state.runs : [],
    loading: readKey !== null && state.key !== readKey,
    error: sameSession ? state.error : null,
    refresh,
  }
}
