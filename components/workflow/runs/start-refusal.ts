/**
 * Why a run could not start in the middle of a workflow, in words for the
 * person who asked. Both refusals leave them the same way out, running the
 * whole workflow, which repeats every action and so stays their choice.
 */

import { SeedHistoryIncompleteError } from "@/lib/workflow/runtime/seed-history"
import { StepInLoopError } from "@/lib/workflow/runtime/step-scope"

export type StartRefusal =
  { key: "historyGone"; params: { steps: string } } | { key: "stepInLoop"; params?: undefined }

/** `null` for any other error. */
export function startRefusalOf(error: unknown): StartRefusal | null {
  if (error instanceof SeedHistoryIncompleteError) {
    return { key: "historyGone", params: { steps: error.missingSteps.join(", ") } }
  }
  return error instanceof StepInLoopError ? { key: "stepInLoop" } : null
}
