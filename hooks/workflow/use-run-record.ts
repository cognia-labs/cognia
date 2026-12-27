"use client"

/**
 * One run and its step events, read from where the run is.
 *
 * On a paired client the run belongs to the Host: its step events never reach
 * this device's tables, so they come from the Host page by page, and the Host's
 * row stands in for a mirror that has not synced yet. Anywhere else both come
 * from the local tables.
 *
 * The read is bounded, because a long run logs every streamed chunk.
 * `loadMoreEvents` raises the bound.
 */

import { useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { getDb } from "@/lib/db/schema"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"
import type { RunExportMetadata } from "@/lib/workflow/runs/run-export"
import type {
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

import { DEFAULT_MAX_HOST_RUN_EVENTS, useHostRunEvents } from "./use-host-run-events"

/** Events the first read holds, and how many each further one adds. */
export const RUN_EVENTS_PAGE = DEFAULT_MAX_HOST_RUN_EVENTS

export interface RunRecord {
  /** Whether the run belongs to a Host this client is paired with. */
  onHost: boolean
  /**
   * `missing`: no such run. `unreachable`: the Host that has it cannot be
   * reached and this device holds no copy.
   */
  status: "loading" | "ready" | "missing" | "unreachable"
  run: WorkflowRunRow | undefined
  events: WorkflowRunEventRow[] | undefined
  /** How much of the run's log `events` is. Set once the run is ready. */
  log: RunExportMetadata | undefined
  canLoadMoreEvents: boolean
  loadMoreEvents: () => void
}

export function useRunRecord(runId: string): RunRecord {
  const onHost = workflowWriteAuthority() === "host"
  const [limitState, setLimitState] = useState({ runId, limit: RUN_EVENTS_PAGE })
  const limit = limitState.runId === runId ? limitState.limit : RUN_EVENTS_PAGE

  // `?? null` so a missing row reads as "not found": `useLiveQuery` is
  // `undefined` while loading, and so is `get` of a missing key.
  const localRun = useLiveQuery(
    async () => (await getDb().workflowRuns.get(runId)) ?? null,
    [runId]
  )
  // A log only grows, so what was read stays read: a further page, or a write
  // to a running run, reads on from the last sequence held. A log that got
  // shorter was cleaned up, and is read again from the start.
  const held = useRef<{ runId: string; events: WorkflowRunEventRow[] }>({ runId, events: [] })
  const localEvents = useLiveQuery(async () => {
    if (onHost) return { events: [] as WorkflowRunEventRow[], total: 0 }
    const after = (sequence: number) =>
      getDb()
        .workflowRunEvents.where("[runId+sequence]")
        .between([runId, sequence], [runId, Number.MAX_SAFE_INTEGER], false, true)
    const total = await after(0).count()
    const known =
      held.current.runId === runId && held.current.events.length <= total ? held.current.events : []
    const next =
      known.length < Math.min(limit, total)
        ? await after(known.at(-1)?.sequence ?? 0)
            .limit(limit - known.length)
            .toArray()
        : []
    const events = next.length > 0 ? [...known, ...next] : known
    held.current = { runId, events }
    return { events, total }
  }, [runId, onHost, limit])
  const host = useHostRunEvents(runId, onHost, { maxEvents: limit })

  const loadMoreEvents = () =>
    setLimitState((previous) => ({
      runId,
      limit: (previous.runId === runId ? previous.limit : RUN_EVENTS_PAGE) + RUN_EVENTS_PAGE,
    }))
  const waiting = {
    onHost,
    run: undefined,
    events: undefined,
    log: undefined,
    canLoadMoreEvents: false,
    loadMoreEvents,
  }
  const pruned = (run: WorkflowRunRow) => ({
    ...(run.prunedAt !== undefined ? { prunedAt: run.prunedAt } : {}),
    ...(run.prunedEventCount !== undefined ? { prunedEventCount: run.prunedEventCount } : {}),
  })

  if (!onHost) {
    if (localRun === null) return { ...waiting, status: "missing" }
    if (!localRun || !localEvents) return { ...waiting, status: "loading" }
    const { events, total } = localEvents
    const truncated = total > events.length
    return {
      ...waiting,
      status: "ready",
      run: localRun,
      events,
      log: {
        completeness:
          localRun.prunedAt !== undefined ? "pruned" : truncated ? "truncated" : "complete",
        source: "local",
        exportedEventCount: events.length,
        totalEventCount: total,
        ...pruned(localRun),
      },
      canLoadMoreEvents: truncated,
    }
  }

  // The Host answering "no such run" wins over a stale mirror, so a run it
  // deleted is never shown as a cached success (ADV-11).
  if (host.authoritativeMissing) return { ...waiting, status: "missing" }
  // An unreachable Host leaves the mirror's row, with the events read so far.
  const offline = host.error !== null && !host.run
  const run = host.run ?? (offline ? localRun : undefined)
  if (offline && localRun === null) return { ...waiting, status: "unreachable" }
  if (!run) return { ...waiting, status: "loading" }
  return {
    ...waiting,
    status: "ready",
    run,
    events: host.events,
    log: {
      ...(offline
        ? { completeness: "offline-snapshot", source: "local-cache" }
        : {
            completeness:
              run.prunedAt !== undefined
                ? "pruned"
                : host.truncated
                  ? "truncated"
                  : host.complete
                    ? "complete"
                    : "partial",
            source: "host",
          }),
      exportedEventCount: host.events.length,
      ...pruned(run),
    },
    canLoadMoreEvents: host.truncated,
  }
}
