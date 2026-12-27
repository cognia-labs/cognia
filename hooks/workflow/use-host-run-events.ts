"use client"

/**
 * A paired client's view of one run's step events.
 *
 * Companion sync carries a run's summary row to a paired client, never its
 * step events: those stay on the Host that ran it. A run detail on a phone
 * read only its local event table, so it showed a run with no steps. This
 * hook reads them from the Host on demand through `workflow_run_events_list`
 * (`lib/workflow/remote/host-commands.ts`), page by page in sequence order,
 * and keeps polling for new events until the run is over.
 *
 * The Host's page also carries the run row as the Host holds it, so a run
 * the client's mirror has not synced yet (a preview it just started) still
 * opens, and a run the Host does not have is reported as `null`.
 */

import { useEffect, useRef, useState } from "react"

import { transport } from "@/lib/tauri/transport-instance"
import type {
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

export interface HostRunEventsPage {
  run: WorkflowRunRow | null
  events: WorkflowRunEventRow[]
  nextSequence: number
  terminal: boolean
}

export interface HostRunEventsState {
  /** `undefined` until the Host answered once; `null` when it has no such run. */
  run: WorkflowRunRow | null | undefined
  events: WorkflowRunEventRow[]
  /** The last read failed; reads keep retrying. */
  error: string | null
  /** True when the Host explicitly answered `run: null` (authoritative missing, ADV-11). */
  authoritativeMissing: boolean
  /** True once the run is terminal and every available page through the end has been read. */
  complete: boolean
  /** True when pagination paused at `maxEvents` with more events still on the Host (R02-08). */
  truncated: boolean
  /** True while waiting for the first response or more pages from the Host. */
  loading: boolean
}

export interface UseHostRunEventsOptions {
  /** Wait between reads while the run is live. */
  pollMs?: number
  /** Events per page. */
  pageSize?: number
  /** Maximum events accumulated in client memory before pausing pagination (R02-08). */
  maxEvents?: number
  /**
   * The Host read; injected by tests. Pass a stable function (module level
   * or memoised): a new one interrupts the read that is under way.
   */
  fetchPage?: (request: {
    runId: string
    afterSequence: number
    limit: number
  }) => Promise<HostRunEventsPage>
}

const DEFAULT_POLL_MS = 2_000
const DEFAULT_PAGE_SIZE = 200
export const DEFAULT_MAX_HOST_RUN_EVENTS = 2_000

const fetchFromHost: NonNullable<UseHostRunEventsOptions["fetchPage"]> = async (request) =>
  (await transport.call("workflow_run_events_list", request)) as HostRunEventsPage

const IDLE: HostRunEventsState = {
  run: undefined,
  events: [],
  error: null,
  authoritativeMissing: false,
  complete: false,
  truncated: false,
  loading: false,
}

export function useHostRunEvents(
  runId: string,
  enabled: boolean,
  options: UseHostRunEventsOptions = {}
): HostRunEventsState {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_HOST_RUN_EVENTS
  const fetchPage = options.fetchPage ?? fetchFromHost
  const [state, setState] = useState<{ key: string; value: HostRunEventsState }>({
    key: "",
    value: IDLE,
  })
  const key = enabled ? runId : ""
  // What was read of a run stays read when `maxEvents` grows: the next page
  // continues after it.
  const held = useRef({ runId, afterSequence: 0, events: [] as WorkflowRunEventRow[] })

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    if (held.current.runId !== runId) held.current = { runId, afterSequence: 0, events: [] }
    let { afterSequence, events } = held.current

    const publish = (value: HostRunEventsState) => {
      if (!cancelled) setState({ key, value })
    }
    const read = async (): Promise<void> => {
      let wait = pollMs
      try {
        const remainingBudget = Math.max(0, maxEvents - events.length)
        const requestLimit = Math.max(1, Math.min(pageSize, remainingBudget || 1))
        const page = await fetchPage({ runId, afterSequence, limit: requestLimit })
        if (cancelled) return
        if (page.run === null) {
          held.current = { runId, afterSequence: 0, events: [] }
          publish({
            run: null,
            events: [],
            error: null,
            authoritativeMissing: true,
            complete: true,
            truncated: false,
            loading: false,
          })
          return
        }
        // Sequences only grow; a page that repeats one (a retried read that
        // raced a live append) adds nothing twice.
        const fresh = page.events.filter((event) => (event.sequence ?? 0) > afterSequence)
        let capped = false
        if (fresh.length > 0) {
          const allowed = Math.max(0, maxEvents - events.length)
          if (fresh.length > allowed) {
            events = [...events, ...fresh.slice(0, allowed)]
            capped = true
          } else {
            events = [...events, ...fresh]
          }
        }
        const lastKeptSeq = events.at(-1)?.sequence
        afterSequence = capped
          ? Math.max(afterSequence, lastKeptSeq ?? afterSequence)
          : Math.max(afterSequence, page.nextSequence)
        held.current = { runId, afterSequence, events }
        const hitCap = capped || (events.length >= maxEvents && !page.terminal)
        const complete = page.terminal && !hitCap
        publish({
          run: page.run,
          events,
          error: null,
          authoritativeMissing: false,
          complete,
          truncated: hitCap,
          loading: !complete && !hitCap,
        })
        if (complete || hitCap) return
        // A full page means more is already waiting: read it now.
        if (page.events.length >= requestLimit) wait = 0
      } catch (error) {
        if (cancelled) return
        setState((current) => {
          const prev = current.key === key ? current.value : IDLE
          return {
            key,
            value: {
              ...prev,
              error: error instanceof Error ? error.message : String(error),
              complete: false,
              loading: false,
            },
          }
        })
        // Back off while the Host is unreachable.
        wait = pollMs * 2
      }
      if (!cancelled) timer = setTimeout(() => void read(), wait)
    }
    void read()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [enabled, runId, key, pollMs, pageSize, maxEvents, fetchPage])

  // A state left from another run (or from before the read was enabled) is
  // never shown for this one.
  return state.key === key && enabled ? state.value : IDLE
}
