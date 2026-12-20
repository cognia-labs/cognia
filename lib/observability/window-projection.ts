/**
 * Attribute over whole traces, THEN narrow to the window and the filters.
 *
 * A time window cuts traces at its edges, a filter cuts them by field, and the
 * read cap cuts the oldest spans away. Every fold the dashboard runs used to
 * see only what survived, and two of them are wrong over a cut trace (audit
 * A10):
 *
 *  - Accounting. A provider mirror carries the same $0.50 as its owner and is
 *    folded into it — but only when the owner is present. Filter the owner out,
 *    or let it start in the previous window, and the mirror is an unowned
 *    measurement again: $0.50 under the filter where the full breakdown showed
 *    $0, and $0.50 in each of two adjacent windows.
 *  - Turns. A filter that keeps only a turn's child spans kept no root, so the
 *    trace list showed the trace while the turn KPIs said there was no turn.
 *
 * {@link tracesToComplete} names the traces whose spans must be fetched whole;
 * {@link projectWindow} attributes over the complete traces and returns the
 * in-window matching spans (carrying the cost their trace attributes to them)
 * and the agent turns those spans belong to.
 */

import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import { accountingSpans } from "@cognia/agent-trace/accounting"
import { logicalTurns, type LogicalTurn } from "./aggregate-series"
import type { TimeRange } from "./time-range"

const identity = (span: AgentTraceSpan) => `${span.traceId}:${span.spanId}`

/**
 * Trace ids whose complete span set is needed to project `read` correctly.
 *
 * With `filtered` set the read holds only matching spans, so any trace in it
 * may be missing an owner or a root: all of them are completed. Without a
 * filter only traces cut by the window or the cap need it — those holding a
 * span whose parent or accounting owner is not in the read.
 */
export function tracesToComplete(read: readonly AgentTraceSpan[], filtered: boolean): string[] {
  if (filtered) return [...new Set(read.map((span) => span.traceId))]
  const present = new Set(read.map(identity))
  const cut = new Set<string>()
  for (const span of read) {
    if (cut.has(span.traceId)) continue
    const owner = span.metadata?.accountingParentSpanId
    const references = [span.parentSpanId, typeof owner === "string" ? owner : undefined]
    if (references.some((id) => id && !present.has(`${span.traceId}:${id}`))) cut.add(span.traceId)
  }
  return [...cut]
}

export interface WindowProjection {
  /**
   * The read's spans (in the window, matching the filters), oldest-first, each
   * an accounting projection over its COMPLETE trace: downstream folds pass
   * their usage and cost through unchanged.
   */
  spans: AgentTraceSpan[]
  /**
   * Agent turns whose root started in the window and whose trace holds at
   * least one of `spans` — the turns the filtered view is about, even when the
   * filter kept only their children.
   */
  turns: LogicalTurn[]
}

export function projectWindow(input: {
  /** In-window spans matching the filters. */
  read: readonly AgentTraceSpan[]
  /** Every span of the traces {@link tracesToComplete} named (may repeat `read`). */
  completion: readonly AgentTraceSpan[]
  range: Pick<TimeRange, "since" | "until">
}): WindowProjection {
  const { read, completion, range } = input
  const shown = new Set(read.map(identity))
  const whole = new Map<string, AgentTraceSpan>()
  for (const span of read) whole.set(identity(span), span)
  // A completed trace's stored spans are authoritative over the read's copy.
  for (const span of completion) whole.set(identity(span), span)
  const attributed = accountingSpans([...whole.values()])

  const spans = attributed
    .filter((span) => shown.has(identity(span)))
    .sort((a, b) => a.startTime - b.startTime)
  const traceIds = new Set(read.map((span) => span.traceId))
  // A completed trace contributes its root from wherever in time it started,
  // so the root's own start decides the window: a turn that began before it
  // belongs to the earlier window, never to both.
  const turns = logicalTurns(attributed).filter(
    (turn) =>
      traceIds.has(turn.traceId) && turn.startTime >= range.since && turn.startTime <= range.until
  )
  return { spans, turns }
}
