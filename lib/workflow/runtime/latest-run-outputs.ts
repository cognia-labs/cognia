/**
 * Non-hook accessor for a workflow's most-recent per-step outputs.
 *
 * Reads `step_completed` event payloads (`{ output }`) from the run event log,
 * keyed by step id. Shared by the headless/runtime `runSingleNode` executor
 * and the UI `useLatestRunOutputs` hook so runtime code stays free of React
 * hooks and Dexie React bindings.
 */

import { getDb } from "@/lib/db/index"
import { readStepResults, type ReusedStepResult } from "./event-log"

export interface LatestRunOutputsOptions {
  /** Use the latest run of any status (default false = latest succeeded run). */
  anyStatus?: boolean
}

/**
 * What each step of the workflow's latest run returned, and how it led on.
 * Returns `{}` when the workflow has no matching run.
 */
export async function getLatestRunResults(
  workflowId: string | undefined,
  options?: LatestRunOutputsOptions
): Promise<Record<string, ReusedStepResult>> {
  if (!workflowId) return {}
  const { workflowRuns } = getDb()
  const latest = options?.anyStatus
    ? workflowRuns
        .where("[workflowId+startedAt]")
        .between([workflowId, 0], [workflowId, Number.POSITIVE_INFINITY])
    : workflowRuns
        .where("[workflowId+status+startedAt]")
        .between([workflowId, "succeeded", 0], [workflowId, "succeeded", Number.POSITIVE_INFINITY])
  const runId = (await latest.reverse().limit(1).primaryKeys())[0]
  return runId ? readStepResults(runId) : {}
}

/** Only the outputs of {@link getLatestRunResults}. */
export async function getLatestRunOutputs(
  workflowId: string | undefined,
  options?: LatestRunOutputsOptions
): Promise<Record<string, unknown>> {
  const results = await getLatestRunResults(workflowId, options)
  return Object.fromEntries(Object.entries(results).map(([id, { output }]) => [id, output]))
}
