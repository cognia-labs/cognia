"use client"

import { useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import {
  getRunListEntries,
  getWorkflowRunRows,
  listFinishedRunEntries,
  listWorkflowRunIds,
  listWorkflowRunRows,
} from "@/lib/db/workflows"
import {
  distinctTriggerKinds,
  filterRuns,
  newestFirst,
  runLeavesWindowAt,
  runWindowCutoff,
  summarizeRuns,
  type RunListEntry,
  type RunListFilters,
  type RunListSummary,
} from "@/lib/workflow/runs/run-list-filter"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

/** The longest `setTimeout` waits; a later one fires at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

export interface RunHistory {
  /** The rows to show, newest first; undefined until they are read. */
  visible?: WorkflowRunRow[]
  /** How many runs the workflow has, whatever the filters; undefined until read. */
  total?: number
  /** Every run the filters match, newest first; undefined until they are read. */
  matched?: RunListEntry[]
  /** Over every run the filters match, however many the list shows. */
  summary?: RunListSummary
  /** Every trigger kind in the workflow's history, and the one filtered by even when no run has it any more. */
  triggerKinds: string[]
  /** Measure the time window from now on, as when the user picks one. */
  refreshWindow: () => void
}

/**
 * The run history of a workflow under some filters. The rows, the numbers above
 * them and what an export takes all come from one reading of the history and one
 * clock. The clock moves on when the oldest run in a rolling window leaves it and
 * when the page comes back into view.
 *
 * The first page does not wait for the whole history when an index can answer
 * the filters, and changing a filter reads none of it again.
 */
export function useRunHistory(
  workflowId: string,
  filters: RunListFilters,
  limit: number
): RunHistory {
  const [now, setNow] = useState(() => Date.now())

  const finished = useLiveQuery(
    async () => ({ workflowId, entries: await listFinishedRunEntries(workflowId) }),
    [workflowId]
  )
  const known = useLiveQuery(
    async () => ({ workflowId, ids: await listWorkflowRunIds(workflowId) }),
    [workflowId]
  )
  // Kept apart from both walks above: a run in progress is written to all the time.
  const unfinished = useLiveQuery(async () => {
    if (finished?.workflowId !== workflowId || known?.workflowId !== workflowId) return undefined
    const read = new Set(finished.entries.map(({ id }) => id))
    return { finished, entries: await getRunListEntries(known.ids.filter((id) => !read.has(id))) }
  }, [workflowId, finished, known])
  // Both of one reading, or a run that has just ended would count twice or not at all.
  const entries = useMemo(
    () =>
      unfinished && unfinished.finished.workflowId === workflowId
        ? [...unfinished.finished.entries, ...unfinished.entries].sort(newestFirst)
        : undefined,
    [workflowId, unfinished]
  )
  const matched = useMemo(
    () => entries && filterRuns(entries, filters, now),
    [entries, filters, now]
  )
  const summary = useMemo(() => matched && summarizeRuns(matched), [matched])
  const { status, window, triggerKind } = filters
  const triggerKinds = useMemo(() => {
    const kinds = distinctTriggerKinds(entries ?? [])
    if (triggerKind === "all" || kinds.includes(triggerKind)) return kinds
    return [...kinds, triggerKind].sort()
  }, [entries, triggerKind])

  const indexed = triggerKind === "all" && filters.query.trim() === ""
  const cutoff = runWindowCutoff(window, now)
  const filtered = indexed ? undefined : matched
  const visible = useLiveQuery(async (): Promise<WorkflowRunRow[] | undefined> => {
    if (indexed) {
      const since = window === "all" ? {} : { since: cutoff }
      return listWorkflowRunRows({ workflowId, status, limit, ...since })
    }
    return filtered && getWorkflowRunRows(filtered.slice(0, limit).map(({ id }) => id))
  }, [workflowId, indexed, status, window, cutoff, limit, filtered])

  const oldest = matched?.at(-1)
  const leavesAt = oldest && runLeavesWindowAt(window, oldest.startedAt)
  useEffect(() => {
    if (leavesAt === undefined) return
    const wait = Math.min(Math.max(0, leavesAt - Date.now()), MAX_TIMEOUT_MS)
    const timer = setTimeout(() => setNow(Date.now()), wait)
    return () => clearTimeout(timer)
  }, [leavesAt, now])
  useEffect(() => {
    if (window === "all") return
    // Timers of a page out of view are late or do not fire at all.
    const onVisible = () => {
      if (document.visibilityState === "visible") setNow(Date.now())
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => document.removeEventListener("visibilitychange", onVisible)
  }, [window])

  return {
    visible,
    total: entries?.length,
    matched,
    summary,
    triggerKinds,
    refreshWindow: () => setNow(Date.now()),
  }
}
