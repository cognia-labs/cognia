"use client"

/**
 * Shared accessor for a workflow's most-recent per-step outputs.
 *
 * Reads `step_completed` event payloads (`{ output }`) from the run event log,
 * keyed by step id. Two consumers:
 *   • the expression editor preview/autocomplete — wants the latest *successful*
 *     run so it never resolves against half-finished data (`anyStatus: false`);
 *   • the inspector NDV data tabs + `runSingleNode` — want the latest run
 *     regardless of status so failed/partial runs still surface data
 *     (`anyStatus: true`).
 *
 * Extracted from the previously-private copy inside `expression-field.tsx`.
 */

import {
  getLatestRunOutputs,
  type LatestRunOutputsOptions,
} from "@/lib/workflow/runtime/latest-run-outputs"
import { useGatedLiveQuery } from "./use-gated-live-query"

export { getLatestRunOutputs, type LatestRunOutputsOptions }

/**
 * Live hook wrapper. `enabled` gates the Dexie liveQuery (paused while dragging
 * / in reduced performance tiers) — same semantics as the previous local copy.
 */
export function useLatestRunOutputs(
  workflowId: string | undefined,
  enabled: boolean,
  options?: LatestRunOutputsOptions
): Record<string, unknown> {
  const anyStatus = options?.anyStatus ?? false
  return useGatedLiveQuery<Record<string, unknown>>(
    () => getLatestRunOutputs(workflowId, { anyStatus }),
    [workflowId, anyStatus],
    {} as Record<string, unknown>,
    enabled
  )
}
