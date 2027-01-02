/**
 * Failures that belong to the run rather than to the step that reported them,
 * and what a run that several steps failed in reports.
 */

import { RunBudgetError } from "@/lib/execution/run-ledger"
import type { WorkflowNode, WorkflowRunError } from "@cognia/plugin-contract/types/workflow/visual"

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

/**
 * An attempt that left no result: it would not stop when told to, or the
 * process died under it. Its side effect may have happened, so the step must
 * not be repeated automatically, and nothing may go on as if it had ended: a
 * default value would hide that somebody has to look at what it did.
 */
export class StepOutcomeUnknownError extends Error {
  readonly code = "step_outcome_unknown" as const
  readonly retryable = false

  constructor(message: string, options?: { cause: Error }) {
    super(message, options)
    this.name = "StepOutcomeUnknownError"
  }
}

/** The step ended because its run was stopped, not because it failed. */
export class RunStoppedError extends Error {
  /** False when the executor said that what it was doing must not be repeated. */
  retryable?: false

  constructor() {
    super("Workflow run aborted")
    this.name = "AbortError"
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

/** Something was done, or may have been, that the run has no record of. */
export function leavesWorkOpen(err: unknown): err is StepRecordError | StepOutcomeUnknownError {
  return err instanceof StepRecordError || err instanceof StepOutcomeUnknownError
}

/** Whether a run ended with such work in it, going by what its row says. */
export function recordsOpenWork(
  error: Pick<WorkflowRunError, "code"> | undefined
): error is WorkflowRunError {
  return error?.code === "step_completion_unrecorded" || error?.code === "step_outcome_unknown"
}

/**
 * A run again was refused: it would repeat a step that may have done its work
 * in the earlier run. Somebody has to look at what it did, and say so.
 */
export class RunLeftWorkOpenError extends Error {
  readonly code = "seed_run_work_open" as const

  constructor(
    readonly seedRunId: string,
    /** The step to check, by label. */
    readonly step: string
  ) {
    super(
      `Step ${step} of run ${seedRunId} may have done its work although the run has no record of ` +
        `it. Check what it did, then run the workflow again from its run history.`
    )
    this.name = "RunLeftWorkOpenError"
  }
}

/**
 * Whether the failure ends (or parks) the whole run. No retry, node setting,
 * loop item policy or workflow error policy may turn one into a result.
 */
export function endsRun(err: unknown): boolean {
  return needsHuman(err) || isBudgetStop(err) || leavesWorkOpen(err)
}

export function isRetryableError(err: unknown): boolean {
  if (endsRun(err)) return false
  if (err instanceof Error) {
    const tagged = (err as Error & { retryable?: boolean }).retryable
    if (typeof tagged === "boolean") return tagged
    // Aborts are never retryable.
    if (err.name === "AbortError") return false
  }
  // Conservative default: retry once. If the error class flagged itself
  // non-retryable above, that wins.
  return true
}

/** Whether the work that ended with a failure may be done again, as its step said. */
const repeatableFailures = new WeakMap<object, boolean>()

export function recordRepeatable(err: object, repeatable: boolean): void {
  repeatableFailures.set(err, repeatable)
}

/**
 * Whether the work that ended with this failure may be done again: the same
 * answer the step's own retries went by.
 */
export function isRepeatableFailure(err: unknown): boolean {
  const said = err !== null && typeof err === "object" ? repeatableFailures.get(err) : undefined
  // Being stopped says nothing about the work. The attempt that was cut off does.
  return said ?? (err instanceof RunStoppedError ? err.retryable !== false : isRetryableError(err))
}

function gravity(err: unknown, absorbed: boolean): number {
  if (leavesWorkOpen(err)) return 5
  if (isBudgetStop(err)) return 4
  if (needsHuman(err)) return 2
  if (err instanceof RunStoppedError) return -1
  if (absorbed) return 0
  return isRepeatableFailure(err) ? 1 : 3
}

/**
 * The failure to report when several steps failed side by side. Which one came
 * first must not decide it: a run that answers a person's question, or that a
 * schedule repeats, would do again what another step has already done.
 *
 * Open work comes first, because only a person can settle it. A failure that
 * must not be repeated ends the run whatever it waits for. One that may be is
 * weaker than a question: the step runs again once the run goes on. `absorbed`
 * says that an ordinary failure is settled by the loop around it, so that it
 * never hides what belongs to the run.
 */
export function graverFailure(current: unknown, next: unknown, absorbed = false): unknown {
  if (current === undefined) return next
  return gravity(next, absorbed) > gravity(current, absorbed) ? next : current
}
