/**
 * Agent-trace span persistence (Dexie v55).
 *
 * One row per finished span. The trace transport
 * (`lib/logging/transports/agent-trace-transport.ts`) is the only writer in
 * production; the hooks layer (`hooks/logging/use-agent-trace-logs.ts`,
 * `hooks/agent-trace/use-agent-trace-analytics.ts`) is the only reader.
 * Pattern mirrors `lib/db/session-usage.ts` — small focused functions, all
 * Dexie queries here so the rest of the app never opens the table directly.
 */

import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import { accountingSpans } from "@cognia/agent-trace/accounting"
import { isErrorSpan, isSettledToolCall } from "@/lib/observability/span-semantics"
import type { AgentTraceSessionAnalyticsSummary } from "@cognia/plugin-contract/types/agent/agent-trace"
import Dexie from "dexie"
import { getDb } from "./schema"
import { uniqueIndexKeys } from "./unique-keys"
import type { AgentTraceStatsSummary } from "@cognia/plugin-contract/lib/db/agent-traces"
export type { AgentTraceStatsSummary } from "@cognia/plugin-contract/lib/db/agent-traces"

/** Idempotent upsert. The span's `id` is the Dexie primary key. */
export async function insertSpan(span: AgentTraceSpan): Promise<void> {
  if (!span.id) return
  await getDb().agentTraces.put(span)
}

/** Bulk upsert used by the transport's flush. Empty arrays no-op. */
export async function bulkInsertSpans(spans: AgentTraceSpan[]): Promise<void> {
  if (spans.length === 0) return
  await getDb().agentTraces.bulkPut(spans)
}

/** Read spans for one session, newest-first. `limit` defaults to 500. */
export async function queryBySession(sessionId: string, limit = 500): Promise<AgentTraceSpan[]> {
  if (!sessionId) return []
  const safeLimit = Math.max(0, Math.floor(limit))
  if (safeLimit === 0) return []
  return getDb()
    .agentTraces.where("[sessionId+startTime]")
    .between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
    .reverse()
    .limit(safeLimit)
    .toArray()
}

/** Read the most-recent N spans across every session, newest-first. Used by
 * the unified log panel's Agent Trace merge (see `useAgentTraceAsLogs`).
 * Uses the v150 global `startTime` index so memory and latency are bounded by
 * the caller's limit rather than total retained telemetry. */
export async function queryRecent(limit = 500): Promise<AgentTraceSpan[]> {
  const safeLimit = Math.max(0, Math.floor(limit))
  if (safeLimit === 0) return []
  return getDb().agentTraces.orderBy("startTime").reverse().limit(safeLimit).toArray()
}

/**
 * Read every span belonging to the most-recent N TRACES, newest-first.
 *
 * {@link queryRecent} counts SPANS, which is wrong for anything that groups by
 * trace afterwards: the eval trace-analysis panel asked for 50 and got however
 * few traces those 50 spans happened to span — one chatty session with 50 tool
 * calls collapsed the whole list to a single row, and there was no way to page
 * further back.
 *
 * `offset` skips whole traces. The global time index is walked in bounded
 * pages until enough distinct trace ids are found; only the selected traces'
 * spans are then materialized through the existing `traceId` index.
 */
export async function queryRecentTraces(limit = 50, offset = 0): Promise<AgentTraceSpan[]> {
  const safeLimit = Math.max(0, Math.floor(limit))
  const safeOffset = Math.max(0, Math.floor(offset))
  if (safeLimit === 0) return []
  const db = getDb()
  const needed = safeOffset + safeLimit
  const scanPageSize = Math.max(100, needed * 4)
  const order: string[] = []
  const seen = new Set<string>()
  const seenSpanIds = new Set<string>()
  let cursorStartTime = Number.POSITIVE_INFINITY
  while (order.length < needed) {
    const page = await (
      cursorStartTime === Number.POSITIVE_INFINITY
        ? db.agentTraces.orderBy("startTime")
        : db.agentTraces.where("startTime").belowOrEqual(cursorStartTime)
    )
      .reverse()
      .limit(scanPageSize)
      .toArray()
    if (page.length === 0) break
    for (const row of page) {
      if (seenSpanIds.has(row.id)) continue
      seenSpanIds.add(row.id)
      if (!seen.has(row.traceId)) {
        seen.add(row.traceId)
        order.push(row.traceId)
        if (order.length >= needed) break
      }
    }
    if (order.length >= needed || page.length < scanPageSize) break
    const oldestStartTime = page[page.length - 1]!.startTime
    if (oldestStartTime < cursorStartTime) {
      cursorStartTime = oldestStartTime
    } else {
      // Every row in this page shared `cursorStartTime`; drain all tied rows
      // at `oldestStartTime` once, then advance strictly below it.
      const tied = await db.agentTraces.where("startTime").equals(oldestStartTime).toArray()
      for (const row of tied) {
        if (seenSpanIds.has(row.id)) continue
        seenSpanIds.add(row.id)
        if (!seen.has(row.traceId)) {
          seen.add(row.traceId)
          order.push(row.traceId)
          if (order.length >= needed) break
        }
      }
      if (order.length >= needed) break
      const nextOlder = await db.agentTraces
        .where("startTime")
        .below(oldestStartTime)
        .reverse()
        .limit(1)
        .toArray()
      if (nextOlder.length === 0) break
      cursorStartTime = nextOlder[0]!.startTime
    }
  }
  const wanted = new Set(order.slice(safeOffset, safeOffset + safeLimit))
  if (wanted.size === 0) return []
  const rows = await db.agentTraces
    .where("traceId")
    .anyOf([...wanted])
    .toArray()
  rows.sort((a, b) => b.startTime - a.startTime)
  return rows
}

/** How many distinct traces exist, for the panel's paging controls. */
export async function countTraces(): Promise<number> {
  return (await uniqueIndexKeys(getDb().agentTraces.orderBy("traceId"))).length
}

/** Read spans whose `startTime` falls in `[since, until]`, oldest-first. Used
 * by the observability dashboard's windowed reads. `until` defaults to "now
 * and later" (no upper bound). Backed by the v150 global time index.
 *
 * `limit` caps the read to the NEWEST N spans in the window — an "all time"
 * window on a heavy install is otherwise an unbounded materialization. It is
 * opt-in: existing callers that need the whole window (the dashboard's
 * percentiles, the retention sweep) simply omit it. Pair it with
 * {@link countByWindow} so the UI can say what it dropped rather than silently
 * showing a partial answer. */
export async function queryByWindow(opts: {
  since: number
  until?: number
  limit?: number
  /**
   * Keep only matching spans, applied INSIDE the cursor walk so `limit` caps
   * the newest MATCHING spans. Filtering the newest N spans afterwards answered
   * a filter for an older group from whatever happened to survive the cap
   * (audit F08).
   */
  match?: (span: AgentTraceSpan) => boolean
}): Promise<AgentTraceSpan[]> {
  const { since, until, limit, match } = opts
  const index = getDb().agentTraces.where("startTime")
  const bounded =
    until === undefined ? index.aboveOrEqual(since) : index.between(since, until, true, true)
  const collection = match ? bounded.filter(match) : bounded
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return collection.toArray()
  }
  // Walk the time index backwards so the cap keeps the newest spans, then
  // restore the oldest-first contract every caller relies on.
  const newest = await collection.reverse().limit(Math.floor(limit)).toArray()
  newest.reverse()
  return newest
}

/** How many spans the window holds, without materializing them. Lets a capped
 * {@link queryByWindow} report the size of what it left behind. */
export async function countByWindow(opts: {
  since: number
  until?: number
  /** Count only matching spans — the same predicate {@link queryByWindow} took. */
  match?: (span: AgentTraceSpan) => boolean
}): Promise<number> {
  const { since, until, match } = opts
  const index = getDb().agentTraces.where("startTime")
  const bounded =
    until === undefined ? index.aboveOrEqual(since) : index.between(since, until, true, true)
  return (match ? bounded.filter(match) : bounded).count()
}

/**
 * Every span of the given traces, whatever their start time. A window read
 * cuts traces at its edges and a filter cuts them by field; accounting and
 * turn outcomes are only correct over whole traces, so the dashboard completes
 * the traces it shows before attributing anything (audit A10).
 */
export async function queryByTraceIds(traceIds: readonly string[]): Promise<AgentTraceSpan[]> {
  const ids = [...new Set(traceIds.filter((id) => typeof id === "string" && id.length > 0))]
  if (ids.length === 0) return []
  return getDb().agentTraces.where("traceId").anyOf(ids).toArray()
}

/** Read all spans for one trace, ordered chronologically (oldest-first) so
 * the trace view can render a proper timeline. */
export async function queryByTrace(traceId: string): Promise<AgentTraceSpan[]> {
  if (!traceId) return []
  return getDb()
    .agentTraces.where("[traceId+startTime]")
    .between([traceId, Dexie.minKey], [traceId, Dexie.maxKey])
    .toArray()
}

/** Aggregate session-level stats from persisted spans. Matches the existing
 * `AgentTraceSessionAnalyticsSummary` contract consumed by the chat-side
 * external-agent manager (`hooks/agent-trace/use-agent-trace-analytics.ts`). */
export async function aggregateBySession(
  sessionId: string
): Promise<AgentTraceSessionAnalyticsSummary> {
  const spans = sessionId
    ? await getDb().agentTraces.where("sessionId").equals(sessionId).toArray()
    : []
  return aggregate(spans)
}

/** Aggregate stats across all spans currently persisted. Cheap on the
 * expected cardinality (≤ low thousands of spans per day) and used by the
 * /logs Agent Trace tab's stats bar. */
export async function aggregateAll(): Promise<AgentTraceSessionAnalyticsSummary> {
  const spans = await getDb().agentTraces.toArray()
  return aggregate(spans)
}

/** Compute the richer stats summary for a span window. The `since` filter
 * is applied client-side because Dexie can't index a global `startTime`
 * cheaply (no compound `startTime`-only index) and the typical cardinality
 * (≤ low thousands of spans) doesn't warrant one. */
export async function aggregateStatsAll(opts?: {
  since?: number
}): Promise<AgentTraceStatsSummary> {
  const rows =
    typeof opts?.since === "number"
      ? await getDb().agentTraces.where("startTime").aboveOrEqual(opts.since).toArray()
      : await getDb().agentTraces.toArray()
  return aggregateStats(rows)
}

/** Same as `aggregateStatsAll` but scoped to one session. */
export async function aggregateStatsBySession(
  sessionId: string,
  opts?: { since?: number }
): Promise<AgentTraceStatsSummary> {
  if (!sessionId) return aggregateStats([])
  const rows =
    typeof opts?.since === "number"
      ? await getDb()
          .agentTraces.where("[sessionId+startTime]")
          .between([sessionId, opts.since], [sessionId, Dexie.maxKey], true, true)
          .toArray()
      : await getDb().agentTraces.where("sessionId").equals(sessionId).toArray()
  return aggregateStats(rows)
}

/**
 * Pure stats fold over spans the caller already holds.
 *
 * Exported because the `/logs` Traces channel reads one window and needs BOTH
 * the trace rollup and these headline numbers from it. Calling
 * `aggregateStatsAll` there would re-read the identical rows from IndexedDB a
 * second time on every tick — the same scan, twice, for one screen.
 */
export function aggregateStats(spans: AgentTraceSpan[]): AgentTraceStatsSummary {
  const base = aggregate(spans)
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheCreationTokens = 0
  let errorCount = 0
  const byModel: AgentTraceStatsSummary["byModel"] = {}
  const bySurface: Record<string, number> = {}
  for (const s of accountingSpans(spans)) {
    if (s.usage) {
      totalInputTokens += s.usage.inputTokens
      totalOutputTokens += s.usage.outputTokens
      totalCacheReadTokens += s.usage.cacheReadTokens
      totalCacheCreationTokens += s.usage.cacheCreationTokens
    }
    if (isErrorSpan(s)) errorCount += 1
    const modelKey = s.responseModel ?? s.requestModel ?? "(unknown)"
    const slot = byModel[modelKey] ?? { spans: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
    slot.spans += 1
    if (s.usage) {
      slot.inputTokens += s.usage.inputTokens
      slot.outputTokens += s.usage.outputTokens
    }
    if (typeof s.costUsdEstimate === "number") slot.costUsd += s.costUsdEstimate
    byModel[modelKey] = slot
    bySurface[s.surface] = (bySurface[s.surface] ?? 0) + 1
  }
  const cacheable = totalInputTokens + totalCacheReadTokens
  const cacheHitRate = cacheable > 0 ? totalCacheReadTokens / cacheable : 0
  return {
    ...base,
    totalSpans: spans.length,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheCreationTokens,
    cacheHitRate,
    errorCount,
    byModel,
    bySurface,
  }
}

/** Drop every span for a session — called when the session itself is deleted. */
export async function deleteSpansForSession(sessionId: string): Promise<void> {
  if (!sessionId) return
  await getDb().agentTraces.where("sessionId").equals(sessionId).delete()
}

/** Trace ids per delete; keeps each `anyOf` and its transaction bounded. */
const PRUNE_TRACE_CHUNK = 500

/**
 * Prune whole TRACES whose every span started before `olderThanMs`. Returns
 * the number of spans removed.
 *
 * Retention deletes traces, never parts of one. The span-wise prune this
 * replaces cut a trace at the cutoff: a turn's root went while the provider
 * mirror that started a minute later stayed, so the dashboard counted one
 * fewer succeeded turn and kept the turn's cost, now unowned (audit A15). A
 * trace still receiving spans inside the window is kept whole.
 */
export async function pruneOlderThan(olderThanMs: number, db = getDb()): Promise<number> {
  if (!Number.isFinite(olderThanMs) || olderThanMs <= 0) return 0
  const table = db.agentTraces
  // Use `toArray()` (indexed `query()` with parallel WebCrypto decrypt) instead
  // of `.each()`, which forces serial cursor decryption + keepalive spin.
  const oldSpans = await table.where("startTime").below(olderThanMs).toArray()
  if (oldSpans.length === 0) return 0
  const candidates = [...new Set(oldSpans.map((span) => span.traceId))]
  const expired: string[] = []
  const LIVENESS_BATCH = 32
  for (let index = 0; index < candidates.length; index += LIVENESS_BATCH) {
    const slice = candidates.slice(index, index + LIVENESS_BATCH)
    const counts = await Promise.all(
      slice.map((traceId) =>
        table
          .where("[traceId+startTime]")
          .between([traceId, olderThanMs], [traceId, Dexie.maxKey])
          .count()
      )
    )
    for (let i = 0; i < slice.length; i++) {
      if (counts[i] === 0) expired.push(slice[i])
    }
  }
  let removed = 0
  for (let index = 0; index < expired.length; index += PRUNE_TRACE_CHUNK) {
    const chunk = expired.slice(index, index + PRUNE_TRACE_CHUNK)
    removed += await table.where("traceId").anyOf(chunk).delete()
  }
  return removed
}

/** Count all persisted spans — drives the observability settings "N traces
 * stored" figure and the empty-state decision without materializing rows. */
export async function countAllSpans(): Promise<number> {
  return getDb().agentTraces.count()
}

/** Drop every persisted span. Distinct from `pruneOlderThan` (retention) — this
 * is the explicit "clear all telemetry" action behind a confirm dialog in the
 * observability settings. Returns the number of rows removed. */
export async function clearAllSpans(): Promise<number> {
  const removed = await getDb().agentTraces.count()
  await getDb().agentTraces.clear()
  return removed
}

/** Test-only: drop every row. Production code should never call this. */
export async function __clearAgentTracesForTesting(): Promise<void> {
  await getDb().agentTraces.clear()
}

function aggregate(spans: AgentTraceSpan[]): AgentTraceSessionAnalyticsSummary {
  if (spans.length === 0) {
    return {
      totalCost: 0,
      toolCallCount: 0,
      toolFailureCount: 0,
      avgLatencyMs: 0,
      eventTypeCounts: {},
    }
  }

  let totalCost = 0
  let toolCallCount = 0
  let toolFailureCount = 0
  let totalDuration = 0
  let durationSampleCount = 0
  let firstTimestamp = Number.POSITIVE_INFINITY
  let lastTimestamp = Number.NEGATIVE_INFINITY
  const eventTypeCounts: Record<string, number> = {}

  for (const span of accountingSpans(spans)) {
    if (typeof span.costUsdEstimate === "number") totalCost += span.costUsdEstimate

    // The dashboard's rule (`windowKpis`): a tool still running or reaped is
    // not a call yet, and an `error` status alone is a failure (audit A11).
    if (isSettledToolCall(span)) {
      toolCallCount += 1
      if (isErrorSpan(span)) toolFailureCount += 1
    }

    if (
      typeof span.durationMs === "number" &&
      Number.isFinite(span.durationMs) &&
      span.metadata?.latencyKnown !== false
    ) {
      totalDuration += span.durationMs
      durationSampleCount += 1
    }

    if (span.startTime < firstTimestamp) firstTimestamp = span.startTime
    const endish = span.endTime ?? span.startTime
    if (endish > lastTimestamp) lastTimestamp = endish

    eventTypeCounts[span.operationName] = (eventTypeCounts[span.operationName] ?? 0) + 1
  }

  return {
    totalCost,
    toolCallCount,
    toolFailureCount,
    avgLatencyMs: durationSampleCount > 0 ? totalDuration / durationSampleCount : 0,
    firstTimestamp: Number.isFinite(firstTimestamp) ? firstTimestamp : undefined,
    lastTimestamp: Number.isFinite(lastTimestamp) ? lastTimestamp : undefined,
    eventTypeCounts,
  }
}
