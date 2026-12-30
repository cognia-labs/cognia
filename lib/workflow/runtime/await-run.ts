/**
 * Wait for a run this caller did not drive to its end: one parked in the
 * capacity queue, one a person has to answer, or one another executor drives.
 */

import { liveQuery } from "dexie"
import { loggers } from "@cognia/logging"
import { getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { cancelWorkflowRun } from "./cancel-run"
import type { RunWorkflowResult } from "./orchestrator"
import { isLeaseLostError } from "./run-lease"

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"])

export function isRunSettled(run: Pick<WorkflowRunRow, "status">): boolean {
  return TERMINAL_RUN_STATUSES.has(run.status)
}

/**
 * Resolves with the run's recorded end. When the caller stops waiting because
 * it was stopped itself, the run it waited for is cancelled with it; a caller
 * that lost its lease only lets go, because its successor waits for the same
 * run. `letGo` names the other reasons that end the wait and not the run.
 */
export function waitForRunEnd(
  runId: string,
  signal: AbortSignal,
  letGo: (reason: unknown) => boolean = isLeaseLostError,
  cancellation: "request" | "await-end" = "request"
): Promise<RunWorkflowResult> {
  const runs = getDb().workflowRuns
  return new Promise((resolve, reject) => {
    const subscription = liveQuery(() => runs.get(runId)).subscribe({
      next: (run) => {
        if (!run) {
          fail(new Error(`Workflow run ${runId} no longer exists`))
        } else if (isRunSettled(run)) {
          finish()
          if (signal.aborted) reject(signal.reason)
          else resolve({ runId, status: run.status, output: run.output, error: run.error })
        }
      },
      error: (error) => fail(error),
    })
    const unsubscribe = onActiveDatabaseChange(() => fail(new Error("Workflow account changed")))
    const onAbort = () => {
      if (!letGo(signal.reason)) {
        void cancelWorkflowRun(runId, "Caller cancelled").catch((error) =>
          loggers.scheduler.warn("Workflow cancellation was not confirmed", { runId, error })
        )
        if (cancellation === "await-end") return
      }
      fail(signal.reason)
    }
    const finish = () => {
      subscription.unsubscribe()
      unsubscribe()
      signal.removeEventListener("abort", onAbort)
    }
    const fail = (error: unknown) => {
      finish()
      reject(error)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
}
