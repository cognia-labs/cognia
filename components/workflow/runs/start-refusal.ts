/**
 * Why a run was not run again, in words for the person who asked, and the way
 * that leaves them. That way repeats actions, so it stays their choice.
 */

import { RunLeftWorkOpenError } from "@/lib/workflow/runtime/run-stop"
import { SeedHistoryIncompleteError } from "@/lib/workflow/runtime/seed-history"
import { StepInLoopError } from "@/lib/workflow/runtime/step-scope"
import type { RetryRunRequest } from "./use-retry-run"

export interface StartRefusal {
  key: "historyGone" | "stepInLoop" | "workOpen"
  params?: Record<string, string>
  /** What they can still ask for instead. */
  instead: { key: "runAll" | "runAgainAnyway"; request: Partial<RetryRunRequest> }
}

const RUN_ALL: StartRefusal["instead"] = {
  key: "runAll",
  request: { mode: "original-version", startStepId: undefined },
}

/** `null` for any other error. */
export function startRefusalOf(error: unknown): StartRefusal | null {
  if (error instanceof SeedHistoryIncompleteError) {
    return {
      key: "historyGone",
      params: { steps: error.missingSteps.join(", ") },
      instead: RUN_ALL,
    }
  }
  if (error instanceof RunLeftWorkOpenError) {
    return {
      key: "workOpen",
      params: { step: error.step },
      instead: { key: "runAgainAnyway", request: { afterCheck: true } },
    }
  }
  return error instanceof StepInLoopError ? { key: "stepInLoop", instead: RUN_ALL } : null
}
