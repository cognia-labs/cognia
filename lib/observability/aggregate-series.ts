/**
 * Time-series bucketing for the observability dashboard.
 *
 * Generalizes `computeVolumeBuckets` from `log-stats-dashboard.tsx` but uses
 * FIXED boundaries from `bucketBoundaries(range)` so empty leading/trailing
 * buckets still render (Grafana behavior) instead of snapping to the data
 * extent. All functions are pure; spans are assumed already windowed to the
 * range (out-of-range spans are skipped defensively).
 *
 * Cost and tokens add up over spans: they are accounting. Request rate, error
 * rate and latency are journey measures, counted over logical turns — one
 * trace, one root span, one outcome (audit F07). A turn's model and tool spans
 * used to enter every denominator beside it, so a turn with three tool calls
 * weighed four times a turn without; they remain for drill-down.
 */

import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import { accountingSpans } from "@cognia/agent-trace/accounting"
import { TURN_INTERRUPTED_REASON } from "@cognia/agent-config-types/turn-outcome"
import { bucketBoundaries, bucketIndex, bucketWidthMs, type TimeRange } from "./time-range"
import { percentilesOf } from "./percentiles"
import { isAgentTurnRoot, isErrorSpan, isSettledToolCall } from "./span-semantics"

/** A single x-axis sample. `t` is the bucket-start epoch ms. */
export interface SeriesPoint {
  t: number
}

export type TimeSeries<K extends string> = {
  points: (SeriesPoint & Record<K, number | null>)[]
}

/**
 * How one logical turn ended, read off its root span (audit A08):
 * `pending` (still running), `incomplete` (reaped without ending),
 * `cancelled` (the user stopped it), `failed` or `succeeded`.
 */
export type TurnOutcome = "succeeded" | "failed" | "cancelled" | "pending" | "incomplete"

export const TURN_OUTCOMES: readonly TurnOutcome[] = [
  "succeeded",
  "failed",
  "cancelled",
  "pending",
  "incomplete",
]

export type TurnOutcomeCounts = Record<TurnOutcome, number>

export interface LogicalTurn {
  traceId: string
  root: AgentTraceSpan
  startTime: number
  outcome: TurnOutcome
  /**
   * End-to-end latency of a settled turn (succeeded or failed). `null` while
   * unsettled, for a cancelled turn (its length is the user's choice) and
   * when the root's latency is unknown — that turn still counts in the error
   * denominator (audit A02).
   */
  latencyMs: number | null
}

export function turnOutcome(root: AgentTraceSpan): TurnOutcome {
  if (root.status === "pending") return "pending"
  if (root.status === "incomplete") return "incomplete"
  if (root.finishReasons?.includes(TURN_INTERRUPTED_REASON)) return "cancelled"
  if (isErrorSpan(root)) return "failed"
  return "succeeded"
}

/**
 * The logical turns among `spans`: one per trace whose AGENT-TURN root
 * (`isAgentTurnRoot`) is among them. A trace whose root started before the
 * window belongs to that earlier window; a trace with no agent-turn root — a
 * standalone retrieval, an MCP call, a workflow run — is not a turn at all
 * (audit F02). Mirrored measurements are folded first (`accountingSpans`), so a
 * mirror is never a second root.
 *
 * Over a FILTERED or windowed subset the root may have been cut away; callers
 * that narrow spans pass turns computed over the complete traces instead
 * (`projectWindow`).
 */
export function logicalTurns(spans: readonly AgentTraceSpan[]): LogicalTurn[] {
  const roots = new Map<string, AgentTraceSpan>()
  for (const span of accountingSpans(spans)) {
    if (!isAgentTurnRoot(span)) continue
    const current = roots.get(span.traceId)
    if (!current || span.startTime < current.startTime) roots.set(span.traceId, span)
  }
  return [...roots.values()].map((root) => {
    const outcome = turnOutcome(root)
    const settled = outcome === "succeeded" || outcome === "failed"
    const latencyKnown =
      root.metadata?.latencyKnown !== false &&
      typeof root.durationMs === "number" &&
      Number.isFinite(root.durationMs)
    return {
      traceId: root.traceId,
      root,
      startTime: root.startTime,
      outcome,
      latencyMs: settled && latencyKnown ? (root.durationMs as number) : null,
    }
  })
}

export function countTurnOutcomes(turns: readonly LogicalTurn[]): TurnOutcomeCounts {
  const counts: TurnOutcomeCounts = {
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    pending: 0,
    incomplete: 0,
  }
  for (const turn of turns) counts[turn.outcome] += 1
  return counts
}

/** Failed share of the settled turns; `null` when none settled. */
function failedShare(counts: TurnOutcomeCounts): number | null {
  const settled = counts.succeeded + counts.failed
  return settled > 0 ? counts.failed / settled : null
}

function bucketByStart<T extends { startTime: number }>(
  items: readonly T[],
  range: TimeRange,
  bucketMs: number
): T[][] {
  const buckets: T[][] = bucketBoundaries(range, bucketMs).map(() => [])
  for (const item of items) {
    const index = bucketIndex(range, bucketMs, item.startTime)
    if (index >= 0) buckets[index].push(item)
  }
  return buckets
}

/**
 * Partition spans into buckets index-aligned to `bucketBoundaries`. Spans are
 * assigned by `startTime`. The returned array length === boundary count.
 */
export function bucketSpans(
  spans: AgentTraceSpan[],
  range: TimeRange,
  bucketMs: number
): AgentTraceSpan[][] {
  return bucketByStart(spans, range, bucketMs)
}

function build<T extends { startTime: number }, K extends string>(
  items: readonly T[],
  range: TimeRange,
  bucketMs: number,
  project: (bucket: T[], t: number) => Record<K, number | null>
): TimeSeries<K> {
  const boundaries = bucketBoundaries(range, bucketMs)
  const buckets = bucketByStart(items, range, bucketMs)
  return {
    points: boundaries.map((t, i) => ({ t, ...project(buckets[i], t) })),
  }
}

/** Total estimated USD cost per bucket. */
export function costSeries(
  spans: AgentTraceSpan[],
  range: TimeRange,
  bucketMs: number
): TimeSeries<"costUsd"> {
  return build(accountingSpans(spans), range, bucketMs, (bucket) => ({
    costUsd: bucket.reduce((sum, s) => sum + (s.costUsdEstimate ?? 0), 0),
  }))
}

/** Token throughput per bucket, split by token class. */
export function tokenSeries(
  spans: AgentTraceSpan[],
  range: TimeRange,
  bucketMs: number
): TimeSeries<"input" | "output" | "cacheRead" | "cacheCreation"> {
  return build(accountingSpans(spans), range, bucketMs, (bucket) => {
    let input = 0
    let output = 0
    let cacheRead = 0
    let cacheCreation = 0
    for (const s of bucket) {
      if (!s.usage) continue
      input += s.usage.inputTokens
      output += s.usage.outputTokens
      cacheRead += s.usage.cacheReadTokens
      cacheCreation += s.usage.cacheCreationTokens
    }
    return { input, output, cacheRead, cacheCreation }
  })
}

/**
 * Turns started per bucket and their rate per second over the time the
 * bucket actually covers (the last one is usually partial).
 */
export function requestRateSeries(
  spans: AgentTraceSpan[],
  range: TimeRange,
  bucketMs: number,
  turns: readonly LogicalTurn[] = logicalTurns(spans)
): TimeSeries<"count" | "perSec"> {
  return build(turns, range, bucketMs, (bucket, t) => ({
    count: bucket.length,
    perSec: bucket.length / (bucketWidthMs(t, bucketMs, range) / 1000),
  }))
}

/**
 * Failed turns, settled turns and the failed share per bucket. The rate is
 * `null` where no turn settled — empty, or only pending, incomplete or
 * cancelled turns — so the line shows a gap rather than a misleading 0%.
 */
export function errorRateSeries(
  spans: AgentTraceSpan[],
  range: TimeRange,
  bucketMs: number,
  turns: readonly LogicalTurn[] = logicalTurns(spans)
): TimeSeries<"errors" | "total" | "errorRate"> {
  return build(turns, range, bucketMs, (bucket) => {
    const counts = countTurnOutcomes(bucket)
    return {
      errors: counts.failed,
      total: counts.succeeded + counts.failed,
      errorRate: failedShare(counts),
    }
  })
}

/** p50/p95/p99 settled-turn latency (ms) per bucket. Null where none is known. */
export function latencyPercentileSeries(
  spans: AgentTraceSpan[],
  range: TimeRange,
  bucketMs: number,
  turns: readonly LogicalTurn[] = logicalTurns(spans)
): TimeSeries<"p50" | "p95" | "p99"> {
  return build(turns, range, bucketMs, (bucket) => {
    const durations = bucket.flatMap((turn) => (turn.latencyMs === null ? [] : [turn.latencyMs]))
    const quantiles = percentilesOf(durations, [0.5, 0.95, 0.99])
    if (!quantiles) return { p50: null, p95: null, p99: null }
    const [p50, p95, p99] = quantiles
    return { p50, p95, p99 }
  })
}

/** Headline KPIs for the stat row over the whole window. */
export interface WindowKpis {
  totalCost: number
  totalSpans: number
  /** Logical turns in the window by outcome. */
  turns: TurnOutcomeCounts
  /** Failed share (0..1) of the settled turns; `null` when none settled. */
  errorRate: number | null
  /** fraction 0..1; cacheRead / (input + cacheRead) */
  cacheHitRate: number
  /** p95 of the settled turns' latency; `null` when none is known. */
  p95LatencyMs: number | null
  /** Turns started per minute over the window. */
  reqPerMin: number
  /** Settled `execute_tool` spans; a tool still running or reaped is not a call yet. */
  toolCalls: number
  /** Of those, how many carried an error. */
  toolFailures: number
}

/**
 * `turns` defaults to the turns among `spans`; a caller that narrowed `spans`
 * to a filter or a window passes the turns of the complete traces.
 */
export function windowKpis(
  spans: AgentTraceSpan[],
  range: TimeRange,
  turns: readonly LogicalTurn[] = logicalTurns(spans)
): WindowKpis {
  let totalCost = 0
  let input = 0
  let cacheRead = 0
  let toolCalls = 0
  let toolFailures = 0
  for (const s of accountingSpans(spans)) {
    totalCost += s.costUsdEstimate ?? 0
    // Same rule as `lib/db/agent-traces.ts:aggregate` — a tool call is an
    // `execute_tool` span, so the two surfaces can never disagree on the count.
    if (isSettledToolCall(s)) {
      toolCalls += 1
      if (isErrorSpan(s)) toolFailures += 1
    }
    if (s.usage) {
      input += s.usage.inputTokens
      cacheRead += s.usage.cacheReadTokens
    }
  }
  const counts = countTurnOutcomes(turns)
  const durations = turns.flatMap((turn) => (turn.latencyMs === null ? [] : [turn.latencyMs]))
  const cacheable = input + cacheRead
  const spanMinutes = Math.max(1 / 60, (range.until - range.since) / 60_000)
  return {
    totalCost,
    totalSpans: spans.length,
    turns: counts,
    errorRate: failedShare(counts),
    cacheHitRate: cacheable > 0 ? cacheRead / cacheable : 0,
    p95LatencyMs: percentilesOf(durations, [0.95])?.[0] ?? null,
    reqPerMin: turns.length / spanMinutes,
    toolCalls,
    toolFailures,
  }
}
