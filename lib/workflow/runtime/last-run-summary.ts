/**
 * Per-step "last run" summaries derived from `workflowRunEvents`. Powers the
 * canvas node footer ("Ran 12s ago · 1.4s") and the inspector's run history
 * tab badge.
 *
 * The derivation is a pure function over an event list so we can unit-test
 * it without Dexie. The hook below wraps it in a `liveQuery` that streams
 * across every run of a workflow.
 *
 * Distinct from `run-status-bridge.ts`, which only tracks the single
 * most-recent run's live state. This module aggregates across history so
 * users see the *previous* run's outcome on each node when they reopen the
 * editor.
 */

"use client"

import Dexie from "dexie"
import { useLiveQuery } from "dexie-react-hooks"
import { getDb } from "@/lib/db/schema"
import { aggregateRunUsage } from "@/lib/workflow/runs/usage-aggregate"
import { stepResultOf } from "./event-log"
import type {
  RunEventType,
  StepUsage,
  WorkflowRunEventRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import type {
  LastRunStatus,
  LastRunSummary,
} from "@cognia/plugin-contract/lib/workflow/runtime/last-run-summary"
export type {
  LastRunStatus,
  LastRunSummary,
} from "@cognia/plugin-contract/lib/workflow/runtime/last-run-summary"

function statusFromType(type: string): LastRunStatus | null {
  switch (type) {
    case "step_completed":
      return "succeeded"
    case "step_failed":
      return "failed"
    case "step_skipped":
      return "skipped"
    default:
      return null
  }
}

function extractErrorMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined
  const obj = payload as Record<string, unknown>
  const msg = obj.message ?? obj.error
  if (typeof msg === "string") return msg.split("\n")[0]
  if (msg && typeof msg === "object") {
    const inner = (msg as Record<string, unknown>).message
    if (typeof inner === "string") return inner.split("\n")[0]
  }
  return undefined
}

function extractExecutionScope(payload: unknown): string {
  if (!payload || typeof payload !== "object") return ""
  const obj = payload as Record<string, unknown>
  if (typeof obj.iteration === "number" || typeof obj.iteration === "string") {
    return `iter:${String(obj.iteration)}`
  }
  if (typeof obj.stepKey === "string" && obj.stepKey.length > 0) {
    return `key:${obj.stepKey}`
  }
  return ""
}

/**
 * Events of several runs in the order they happened. Within a run that is the
 * durable `sequence`: a run resumed after the clock was set back writes later
 * events with smaller timestamps. Between runs only the clock can say.
 */
function inOrder(events: readonly WorkflowRunEventRow[]): WorkflowRunEventRow[] {
  const latestByRun = new Map<string, number>()
  return [...events]
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.ts - b.ts)
    .map((event) => {
      const at = Math.max(event.ts, latestByRun.get(event.runId) ?? event.ts)
      latestByRun.set(event.runId, at)
      return { event, at }
    })
    .sort((a, b) => a.at - b.at)
    .map(({ event }) => event)
}

/**
 * Derive per-step summaries from the events of a workflow's recent runs.
 *
 * Algorithm:
 *   1. Put the events in the order they happened ({@link inOrder}).
 *   2. Isolate start timestamps, attempt counts, and handled-failure trackers
 *      per `(runId, stepId, iteration/scope)` so concurrent runs executing the
 *      same step never cross-contaminate errors or durations (ADV-10).
 *   3. On terminal event: emit a summary keyed by stepId (latest terminal wins).
 */
export function deriveLastRunSummary(
  events: ReadonlyArray<WorkflowRunEventRow>
): Record<string, LastRunSummary> {
  const startedAt = new Map<string, number>()
  const attempts = new Map<string, number>()
  // Failure message seen since the step's last start within the SAME
  // (runId, stepId, executionScope) — a step_completed arriving while this is
  // set means per-node error handling substituted an output for THIS execution.
  const failedSinceStart = new Map<string, string | undefined>()
  const out: Record<string, LastRunSummary> = {}
  for (const ev of inOrder(events)) {
    // A step that reused a result did not run here: what the summary says about
    // it stays what the run that produced the result said.
    if (!ev.stepId || (ev.type === "step_skipped" && stepResultOf(ev))) continue
    const scope = extractExecutionScope(ev.payload)
    const runStepKey = `${ev.runId}\0${ev.stepId}`
    const execKey = scope ? `${runStepKey}\0${scope}` : runStepKey
    if (ev.type === "step_started") {
      startedAt.set(execKey, ev.ts)
      attempts.set(runStepKey, (attempts.get(runStepKey) ?? 0) + 1)
      failedSinceStart.delete(execKey)
      continue
    }
    const status = statusFromType(ev.type)
    if (!status) continue
    if (status === "failed") {
      failedSinceStart.set(execKey, extractErrorMessage(ev.payload))
    }
    const handled = status === "succeeded" && failedSinceStart.has(execKey)
    const start = startedAt.get(execKey) ?? 0
    out[ev.stepId] = {
      status,
      runId: ev.runId,
      startedAt: start,
      finishedAt: ev.ts,
      durationMs: start > 0 ? Math.max(0, ev.ts - start) : 0,
      errorMessage:
        status === "failed"
          ? extractErrorMessage(ev.payload)
          : handled
            ? failedSinceStart.get(execKey)
            : undefined,
      attempt: attempts.get(runStepKey) ?? 1,
      ...(handled ? { handled: true } : {}),
    }
    // Reset only this execution's start tracker so a re-attempt (which fires
    // another `step_started`) measures duration correctly without affecting
    // any concurrent run executing the same node.
    startedAt.delete(execKey)
  }
  return out
}

/**
 * Attach per-step token/cost figures to summaries. Split out so the pure
 * derivation stays testable without the aggregate, and so a step with no usage
 * carries no `usage` key at all rather than a row of zeros. A summary that
 * names its run only takes usage that run reported.
 *
 * Groups `step_usage` events by `runId` in a single O(E) pass instead of
 * re-filtering the full event array once per run (ADV-12).
 */
export function withStepUsage(
  summaries: Record<string, LastRunSummary>,
  events: ReadonlyArray<WorkflowRunEventRow>
): Record<string, LastRunSummary> {
  const usageByRun = new Map<string, WorkflowRunEventRow[]>()
  let needsGlobal = false
  for (const summary of Object.values(summaries)) {
    if (summary.runId === undefined) {
      needsGlobal = true
      break
    }
  }
  const allUsage: WorkflowRunEventRow[] = []
  for (const ev of events) {
    if (ev.type !== "step_usage") continue
    if (needsGlobal) allUsage.push(ev)
    let bucket = usageByRun.get(ev.runId)
    if (!bucket) {
      bucket = []
      usageByRun.set(ev.runId, bucket)
    }
    bucket.push(ev)
  }
  const globalPerStep = needsGlobal ? aggregateRunUsage(allUsage).perStep : undefined
  const perRun = new Map<string, Record<string, StepUsage>>()
  const usageFor = (stepId: string, runId: string | undefined) => {
    if (runId === undefined) return globalPerStep?.[stepId]
    let steps = perRun.get(runId)
    if (!steps) {
      const runEvents = usageByRun.get(runId)
      steps = runEvents ? aggregateRunUsage(runEvents).perStep : {}
      perRun.set(runId, steps)
    }
    return steps[stepId]
  }
  const out: Record<string, LastRunSummary> = {}
  for (const [stepId, summary] of Object.entries(summaries)) {
    const usage = usageFor(stepId, summary.runId)
    out[stepId] =
      usage && usage.totalTokens > 0
        ? {
            ...summary,
            usage: {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              totalTokens: usage.totalTokens,
              ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
            },
          }
        : summary
  }
  return out
}

const RECENT_SUMMARY_RUN_LIMIT = 50

/** What {@link deriveLastRunSummary} and {@link withStepUsage} read. */
const SUMMARY_EVENT_TYPES: readonly RunEventType[] = [
  "step_started",
  "step_completed",
  "step_failed",
  "step_skipped",
  "step_usage",
]

/**
 * Live hook that aggregates `step_completed/failed/skipped` events across
 * recent runs of a workflow and returns the latest summary per stepId.
 * Returns an empty object until the first row settles.
 */
export function useLastRunSummaryByStep(
  workflowId: string | undefined
): Record<string, LastRunSummary> {
  const map = useLiveQuery(
    async () => (workflowId ? loadLastRunSummaryByStep(workflowId) : {}),
    [workflowId],
    {} as Record<string, LastRunSummary>
  )
  return map ?? ({} as Record<string, LastRunSummary>)
}

/**
 * The query behind {@link useLastRunSummaryByStep}, for hosts without React
 * (the CLI copilot mirrors it into its editor store through Dexie `liveQuery`).
 *
 * Uses key-only indexed lookup on `[workflowId+startedAt]` (no full snapshot
 * deserialization) + a single batched event query instead of N+1 serial per-run
 * queries (ADV-12). It reads only the event types the summaries are made of;
 * the streamed chunks of the same runs stay on disk.
 */
export async function loadLastRunSummaryByStep(
  workflowId: string
): Promise<Record<string, LastRunSummary>> {
  const db = getDb()
  let runIds = (await db.workflowRuns
    .where("[workflowId+startedAt]")
    .between([workflowId, Dexie.minKey], [workflowId, Dexie.maxKey], true, true)
    .reverse()
    .limit(RECENT_SUMMARY_RUN_LIMIT)
    .primaryKeys()) as string[]
  if (runIds.length === 0) {
    // Legacy rows missing `startedAt` are absent from the compound index.
    runIds = (await db.workflowRuns
      .where("workflowId")
      .equals(workflowId)
      .limit(RECENT_SUMMARY_RUN_LIMIT)
      .primaryKeys()) as string[]
  }
  if (runIds.length === 0) return {}
  const all = await db.workflowRunEvents
    .where("[runId+type]")
    .anyOf(runIds.flatMap((runId) => SUMMARY_EVENT_TYPES.map((type) => [runId, type])))
    .toArray()
  return withStepUsage(deriveLastRunSummary(all), all)
}
