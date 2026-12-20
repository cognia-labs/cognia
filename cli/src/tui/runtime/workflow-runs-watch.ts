/**
 * Live subscription over a workflow's run history, mirroring `workflow-run-watch`
 * but for the run-LIST (used by an auto-refreshing `/workflow inspect`). The
 // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
 // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
 // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
 * default `subscribe` wraps Dexie `Dexie.liveQuery(listWorkflowRuns)`; tests inject a
 * synchronous emitter. Failure to subscribe degrades silently — the overlay
 * simply shows its first (static) snapshot.
 */
import { listWorkflowRuns } from "@/lib/db/workflows"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { createDexieLiveWatch, dexieLiveQuerySubscribe } from "./shared"

export type RunsWatchSubscribe = (
  workflowId: string,
  next: (runs: WorkflowRunRow[]) => void
) => () => void

export interface RunsWatchDeps {
  workflowId: string
  onRuns: (runs: WorkflowRunRow[]) => void
  /** Test seam; defaults to Dexie liveQuery over listWorkflowRuns. */
  subscribe?: RunsWatchSubscribe
}

function defaultSubscribe(workflowId: string, next: (runs: WorkflowRunRow[]) => void): () => void {
  return dexieLiveQuerySubscribe(() => listWorkflowRuns({ workflowId }), next)
}

export function startRunsWatch(deps: RunsWatchDeps): { stop: () => void } {
  const subscribe = deps.subscribe ?? defaultSubscribe
  return createDexieLiveWatch<WorkflowRunRow[]>(
    (next) => subscribe(deps.workflowId, next),
    (runs) => deps.onRuns(runs)
  )
}
