"use client"

/**
 * Windowed, filtered span source for the `/logs` Traces channel — the single
 * Dexie read behind BOTH of its sub-views. Reads persisted spans in
 * `[range.since, range.until]` via Dexie `useLiveQuery` (so any new span lands
 * within the transport's ~1s flush).
 *
 * `tick` participates in the query deps so relative time windows re-fetch as
 * the wall clock advances even when the table is otherwise idle.
 *
 * Three rules keep every number on the channel about the same, complete facts:
 *
 *  - **Filter inside the read, cap after it.** The read is capped at
 *    {@link SPAN_READ_CAP} newest spans, and the filters are applied inside the
 *    cursor walk, so the cap keeps the newest MATCHING spans. Filtering the
 *    newest 20 000 spans afterwards answered a filter for an older group from
 *    whatever happened to survive the cap (audit F08). When the cap bites the
 *    hook says so (`truncated`, `spanCount` of `windowSpanCount`).
 *  - **Attribute over whole traces, then narrow.** A window or a filter cuts
 *    traces; accounting and turn outcomes over a cut trace re-count a mirror
 *    whose owner was cut away and lose the root of a turn whose children were
 *    kept (audit A10). The traces that need it are completed from the table
 *    (`tracesToComplete` → `queryByTraceIds`) and `projectWindow` attributes over
 *    them before narrowing. `spans` are those projections; `turns` the agent
 *    turns they belong to.
 *  - **An answer carries the window it answers.** `useLiveQuery` keeps the
 *    previous answer while a new query runs, which is what keeps a refresh from
 *    flashing the grid — but the previous answer is about the previous window.
 *    `range` is the window `spans` / `turns` were read for, and the series must
 *    be bucketed over it: bucketing the old spans over the new window drew a KPI
 *    of $1 above an empty chart until the read caught up (audit A11). `stale`
 *    says the window or the filters moved and the read has not answered yet.
 *
 * A failed read is caught INSIDE the live query and reported as `error`, with
 * `retry()` to run it again. `useLiveQuery` rethrows a rejected query during
 * render, which would have taken the whole `/logs` page down to its error
 * boundary for what is usually a transient IndexedDB hiccup (a blocked
 * upgrade, a quota spike); left uncaught the other way it read as "loading"
 * forever. Both sub-views render the error with a Retry button instead.
 */

import { useCallback, useMemo, useState } from "react"
import { useClientLiveQuery } from "@/hooks/data"
import { countByWindow, queryByTraceIds, queryByWindow } from "@/lib/db/agent-traces"
import { isFilterEmpty, spanMatchesFilters, type TraceFilters } from "@/lib/observability/filters"
import type { LogicalTurn } from "@/lib/observability/aggregate-series"
import type { TimeRange } from "@/lib/observability/time-range"
import { projectWindow, tracesToComplete } from "@/lib/observability/window-projection"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"

const EMPTY: AgentTraceSpan[] = []
const NO_TURNS: LogicalTurn[] = []

/** Newest-N ceiling on a single window read. */
export const SPAN_READ_CAP = 20_000

export interface ObservabilityData {
  /**
   * In-window spans matching the filters (oldest-first), each carrying the
   * usage and cost its complete trace attributes to it.
   */
  spans: AgentTraceSpan[]
  /** Agent turns started in `range` whose trace holds one of `spans`. */
  turns: LogicalTurn[]
  /** The window `spans` and `turns` were read for — bucket series over THIS. */
  range: TimeRange
  /** The requested window or filters differ from the ones `spans` answers. */
  stale: boolean
  /** Spans before filtering — used to populate filter-bar option lists. */
  windowSpans: AgentTraceSpan[]
  loading: boolean
  /** Spans the view holds. Equals `windowSpanCount` unless the cap bit. */
  spanCount: number
  /** Spans the window holds under the filters, counted without materializing them. */
  windowSpanCount: number
  /** True when the window holds more matching spans than {@link SPAN_READ_CAP}. */
  truncated: boolean
  /** The window read failed; `null` while it succeeds or is in flight. */
  error: Error | null
  /** Run the window read again (after a failure, typically). */
  retry: () => void
}

interface WindowRead {
  key: string
  range: TimeRange
  all: AgentTraceSpan[]
  matching: AgentTraceSpan[]
  completion: AgentTraceSpan[]
  matchingCount: number
}

type ReadResult<T> = { ok: true; value: T } | { ok: false; error: Error; key: string }

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause))
}

function readKey(range: TimeRange, filters: TraceFilters, limit: number): string {
  return JSON.stringify([range.since, range.until, limit, filters])
}

export interface UseObservabilityDataOptions {
  /** Override the read cap. Exists for tests — production wants {@link SPAN_READ_CAP}. */
  limit?: number
}

export function useObservabilityData(
  range: TimeRange,
  filters: TraceFilters,
  tick: number,
  options: UseObservabilityDataOptions = {}
): ObservabilityData {
  const limit =
    typeof options.limit === "number" && options.limit > 0 ? options.limit : SPAN_READ_CAP
  // Bumped by `retry()`; a dep of the read so it re-runs on demand.
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  const key = readKey(range, filters, limit)

  const read = useClientLiveQuery<ReadResult<WindowRead> | null>(
    async () => {
      try {
        const window = { since: range.since, until: range.until }
        const filtered = !isFilterEmpty(filters)
        const match = filtered
          ? (span: AgentTraceSpan) => spanMatchesFilters(span, filters)
          : undefined
        const all = await queryByWindow({ ...window, limit })
        const matching = match ? await queryByWindow({ ...window, limit, match }) : all
        // Cheap key-only count, so "you are seeing the newest 20 000 of 61 004"
        // is available without a second materialization.
        const matchingCount = await countByWindow({ ...window, match })
        const completion = await queryByTraceIds(tracesToComplete(matching, filtered))
        return {
          ok: true,
          value: { key, range, all, matching, completion, matchingCount },
        }
      } catch (cause) {
        return { ok: false, error: toError(cause), key }
      }
    },
    // `key` covers range, filters and limit.
    [key, tick, attempt],
    null
  )

  const answer = read && read.ok ? read.value : undefined
  const projection = useMemo(
    () =>
      answer
        ? projectWindow({
            read: answer.matching,
            completion: answer.completion,
            range: answer.range,
          })
        : undefined,
    [answer]
  )

  const error = read && !read.ok ? read.error : null
  const spans = projection?.spans ?? EMPTY
  const shownCount = answer?.matching.length ?? 0
  const total = answer?.matchingCount ?? 0

  return {
    spans,
    turns: projection?.turns ?? NO_TURNS,
    range: answer?.range ?? range,
    stale: answer !== undefined && answer.key !== key,
    windowSpans: answer?.all ?? EMPTY,
    loading: read === undefined || read === null,
    spanCount: shownCount,
    windowSpanCount: total,
    truncated: total > shownCount,
    error,
    retry,
  }
}
