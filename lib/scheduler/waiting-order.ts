/**
 * Which waiting start gets the next free slot (ADR-0288 §11).
 *
 * More urgent work goes first, and equal urgency goes in turn. Waiting makes a
 * start more urgent, one level each half hour, so new urgent work cannot keep
 * an old start waiting for ever.
 */

import type { AgentTaskPriority } from "@/types/agent/agent-task"

export const WAITING_LEVEL_MS = 30 * 60_000

const LEVELS: Record<AgentTaskPriority, number> = { low: 0, normal: 1, high: 2, critical: 3 }

export interface WaitingStart {
  /** When it began to wait, in ms. */
  since: number
  /** Only a board task has one. Everything else counts as normal. */
  priority?: AgentTaskPriority
}

/** The starts in the order they get a slot. */
export function orderWaitingStarts<T extends WaitingStart>(starts: readonly T[], now: number): T[] {
  const level = (start: WaitingStart) =>
    LEVELS[start.priority ?? "normal"] + Math.floor((now - start.since) / WAITING_LEVEL_MS)
  return [...starts].sort((a, b) => level(b) - level(a) || a.since - b.since)
}
