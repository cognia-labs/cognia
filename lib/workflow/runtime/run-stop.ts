/** Failures that belong to the run rather than to the step that reported them. */

import { RunBudgetError } from "@/lib/execution/run-ledger"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

/**
 * The step did its work and the run's log would not take the completion. The
 * work must not be done again, and a run whose log misses it cannot be resumed
 * safely.
 */
export class StepRecordError extends Error {
  readonly code = "step_completion_unrecorded" as const
  readonly retryable = false

  constructor(node: WorkflowNode, cause: unknown) {
    super(
      `Step ${node.id} (${node.type}) succeeded, but its completion could not be recorded: ` +
        (cause instanceof Error ? cause.message : String(cause)),
      { cause }
    )
    this.name = "StepRecordError"
  }
}

/** The step needs a person before it, and so the run, can go on. */
export function needsHuman(err: unknown): err is Error {
  return err instanceof Error && "needsHuman" in err && err.needsHuman === true
}

/** The run's ledger refused more spending. A wait the run's own stop cut short is not that. */
export function isBudgetStop(err: unknown): err is RunBudgetError {
  return err instanceof RunBudgetError && err.reason !== "cancelled"
}

/**
 * Whether the failure ends (or parks) the whole run. No retry, node setting,
 * loop item policy or workflow error policy may turn one into a result.
 */
export function endsRun(err: unknown): boolean {
  return needsHuman(err) || isBudgetStop(err) || err instanceof StepRecordError
}
