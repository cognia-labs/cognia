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
import type { TaskRun, TaskWorkspace } from "@/lib/task-workspace/types"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"

export interface SessionLedgerRun {
  run: TaskRun
  task: TaskWorkspace
}

export interface SessionLedgerRuns {
  runs: SessionLedgerRun[]
  loading: boolean
  error: string | null
  refresh: () => void
}

/** Flatten tasks and their runs into one list, oldest run first. */
export function orderSessionLedgerRuns(
  entries: ReadonlyArray<{ task: TaskWorkspace; runs: readonly TaskRun[] }>
): SessionLedgerRun[] {
  return entries
    .flatMap(({ task, runs }) => runs.map((run) => ({ run, task })))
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
  // A settled run publishes a provisional revision for its session's active
  // task; reading it re-lists when the agent finishes while the tab is open.
  const provisionalRevision = useTaskWorkspaceStore((store) => {
    const active = sessionId ? store.activeBySession[sessionId] : undefined
    return active ? (store.provisionalByRun[active.runId]?.revision ?? 0) : 0
  })

  useEffect(() => onTaskWorkspaceLedgerChange(refresh), [refresh])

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

  const readKey = sessionId ? `${sessionId}:${epoch}:${provisionalRevision}` : null
  useEffect(() => {
    if (!sessionId || !readKey) return
    let cancelled = false
    void listTaskWorkspaces(sessionId)
      .then(async (tasks) => {
        const entries = await Promise.all(
          tasks.map(async (task) => ({ task, runs: await listTaskRuns(task.taskId) }))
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
