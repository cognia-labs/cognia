/**
 * Backfill slot enumeration — pure helpers for re-running past schedule slots
 * over a [start, end] range (Temporal backfill semantics).
 *
 * Only cron and interval triggers have a deterministic historical schedule;
 * once/event triggers enumerate to an empty list. The engine method
 * `backfillTask` (task-scheduler.ts) executes the enumerated slots
 * sequentially with `triggerSource: "backfill"` and never touches the live
 * `nextRunAt` cadence. The UI uses this enumerator for its slot-count preview.
 */

import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { TaskVersion } from "./task-wire"
import { intervalAnchor } from "./lifecycle-plan"
import { expandSchedule } from "./upcoming-occurrences"

/** Hard cap on enumerated slots to prevent runaway ranges. */
export const BACKFILL_MAX_SLOTS = 1000

/**
 * Status breakdown of the executions returned by a manual backfill batch.
 * Keeps accepted/returned rows distinct from completed runs so failed,
 * skipped, queued, or cancelled entries are never miscounted as completed.
 */
export interface BackfillRange {
  expectedTask?: TaskVersion
  start: Date
  end: Date
  reprocess?: "missing" | "failed" | "all"
  concurrency?: number
}

export interface BackfillSlot {
  scheduledFor: Date
  status: "missing" | "failed" | "completed" | "running"
}

export interface BackfillCandidate extends BackfillSlot {
  latestExecutionId?: string
}

export function selectBackfillSlot(
  slot: BackfillSlot,
  mode: BackfillRange["reprocess"] = "missing"
): boolean {
  return slot.status !== "running" && (mode === "all" || mode === slot.status)
}

export interface BackfillSummary {
  total: number
  completed: number
  failed: number
  skipped: number
  pending: number
  running: number
  cancelled: number
  executions: TaskExecution[]
}

export function emptyBackfillSummary(): BackfillSummary {
  return {
    total: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    running: 0,
    cancelled: 0,
    executions: [],
  }
}

export function summarizeBackfillExecutions(executions: readonly TaskExecution[]): BackfillSummary {
  const summary = emptyBackfillSummary()
  summary.total = executions.length
  summary.executions = [...executions]
  for (const execution of executions) {
    switch (execution.status) {
      case "completed":
        summary.completed += 1
        break
      case "failed":
        summary.failed += 1
        break
      case "skipped":
        summary.skipped += 1
        break
      case "pending":
        summary.pending += 1
        break
      case "running":
        summary.running += 1
        break
      case "cancelled":
        summary.cancelled += 1
        break
    }
  }
  return summary
}

/** Inclusive historical window. A pending one-time override only affects future fires. */
export function enumerateBackfillSlots(
  task: ScheduledTask,
  start: Date,
  end: Date,
  maxSlots: number = BACKFILL_MAX_SLOTS
): Date[] {
  if (end.getTime() < start.getTime() || maxSlots <= 0) return []
  const { trigger } = task
  if (trigger.type !== "cron" && trigger.type !== "interval") return []
  return expandSchedule(
    {
      type: trigger.type,
      cron: trigger.cronExpression,
      intervalMs: trigger.intervalMs,
      intervalAnchorMs: trigger.type === "interval" ? intervalAnchor(task).getTime() : undefined,
      timezone: trigger.timezone,
      excludedDates: trigger.excludedDates,
    },
    new Date(start.getTime() - 1),
    new Date(end.getTime() + 1),
    maxSlots
  )
}
