/**
 * Display helpers shared by every Runs UI surface. Pure functions with no
 * React dependency so the orchestrator can also use them in toast strings.
 */

import type {
  WorkflowRunRow,
  WorkflowRunEventRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { groupStepExecutions, type StepExecutionView } from "@/lib/workflow/runs/step-executions"

export function formatRunStartedAt(ts: number): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return "—"
  // Use a locale-aware short form. The user's locale is whatever the
  // browser picked; for the runs list we don't pull from next-intl since
  // the result is just informational text.
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
}

export function formatRunDuration(
  run: Pick<WorkflowRunRow, "startedAt" | "completedAt" | "status">
): string {
  if (run.status === "running" || run.status === "waiting" || run.status === "paused") {
    return "running"
  }
  if (typeof run.completedAt !== "number") return "—"
  return formatDurationMs(run.completedAt - run.startedAt)
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—"
  if (ms < 1000) return `${ms} ms`
  const totalSec = ms / 1000
  if (totalSec < 60) return `${totalSec.toFixed(totalSec < 10 ? 2 : 1)} s`
  const minutes = Math.floor(totalSec / 60)
  const seconds = Math.round(totalSec % 60)
  if (minutes < 60) return `${minutes}m ${seconds}s`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return `${hours}h ${remMin}m`
}

interface StepSpan {
  stepId: string
  startTs: number
  endTs: number
  status: "running" | "succeeded" | "failed" | "skipped"
  attemptCount: number
}

/**
 * Roll the per-event log into one span per stepId, from the first time the step
 * ran to the last time it ended. Each retry and each loop item is an execution
 * of its own: only a repeated attempt counts as a retry, the step is running
 * while any item is, and an item that failed for good is not covered by one that
 * ended after it.
 */
export function buildSpans(events: WorkflowRunEventRow[], fallbackEnd: number): StepSpan[] {
  const eventsByStep = new Map<string, WorkflowRunEventRow[]>()
  for (const event of events) {
    if (!event.stepId) continue
    const own = eventsByStep.get(event.stepId)
    if (own) own.push(event)
    else eventsByStep.set(event.stepId, [event])
  }
  return [...eventsByStep]
    .flatMap(([stepId, own]) => {
      const { executions } = groupStepExecutions(own)
      return executions.length > 0 ? [spanOf(stepId, executions, fallbackEnd)] : []
    })
    .sort((a, b) => a.startTs - b.startTs)
}

function spanOf(
  stepId: string,
  executions: readonly StepExecutionView[],
  fallbackEnd: number
): StepSpan {
  const last = executions.reduce((a, b) => (b.lastTs >= a.lastTs ? b : a))
  const willRepeat = (execution: StepExecutionView) =>
    execution.events.some((event) => event.type === "step_retrying")
  const status: StepSpan["status"] =
    executions.some((execution) => execution.status === "running") || willRepeat(last)
      ? "running"
      : executions.some((execution) => execution.status === "failed" && !willRepeat(execution))
        ? "failed"
        : last.status === "skipped"
          ? "skipped"
          : "succeeded"
  return {
    stepId,
    startTs: Math.min(...executions.map(({ started, firstTs }) => started?.ts ?? firstTs)),
    endTs:
      status === "running"
        ? fallbackEnd
        : Math.max(...executions.map(({ terminal, lastTs }) => terminal?.ts ?? lastTs)),
    status,
    attemptCount:
      status === "skipped"
        ? 0
        : 1 + executions.filter(({ attempt }) => attempt !== undefined && attempt > 1).length,
  }
}

export type { StepSpan }
