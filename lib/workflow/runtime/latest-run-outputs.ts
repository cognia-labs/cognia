/**
 * Non-hook accessor for a workflow's most-recent per-step outputs.
 *
 * Reads `step_completed` event payloads (`{ output }`) from the run event log,
 * keyed by step id. Shared by the headless/runtime `runSingleNode` executor
 * and the UI `useLatestRunOutputs` hook so runtime code stays free of React
 * hooks and Dexie React bindings.
 */

import { getDb } from "@/lib/db/index"

export interface LatestRunOutputsOptions {
  /** Use the latest run of any status (default false = latest succeeded run). */
  anyStatus?: boolean
}

/**
 * Non-hook async accessor. Returns `{}` when the workflow has no matching run.
 */
export async function getLatestRunOutputs(
  workflowId: string | undefined,
  options?: LatestRunOutputsOptions
): Promise<Record<string, unknown>> {
  if (!workflowId) return {}
  const db = getDb()
  const rows = await db.workflowRuns
    .where("[workflowId+startedAt]")
    .between([workflowId, 0], [workflowId, Number.POSITIVE_INFINITY])
    .reverse()
    .limit(options?.anyStatus ? 1 : 5)
    .toArray()
  const run = options?.anyStatus ? rows[0] : rows.find((r) => r.status === "succeeded")
  if (!run) return {}
  const events = await db.workflowRunEvents
    .where("[runId+ts]")
    .between([run.id, 0], [run.id, Number.POSITIVE_INFINITY])
    .toArray()
  const out: Record<string, unknown> = {}
  for (const ev of events) {
    if (ev.type === "step_completed" && ev.stepId) {
      const payload = ev.payload as { output?: unknown } | undefined
      if (payload && "output" in payload) out[ev.stepId] = payload.output
    }
  }
  return out
}
