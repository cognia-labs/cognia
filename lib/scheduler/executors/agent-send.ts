/**
 * Whether an agent was handed a scheduled task's instruction (ADR-0288).
 *
 * The mark is saved on the execution before the instruction leaves, so a run
 * that ends any way after it, a failure or a restart, is known to have had an
 * agent at work and never sends the instruction again by itself. Until the
 * mark, a failure did nothing and may be tried again. Closing steps after the
 * agent finished are repeated on their own (`finish`).
 */

import {
  isRetryableTerminalReason,
  type ScheduledTask,
  type TaskExecution,
  type TaskExecutorResult,
} from "@/types/scheduler"
import { holdExecutionClock } from "../execution-clock"
import { createTaskStepRetry } from "../retry-policy"
import { schedulerDb } from "../scheduler-db"

export interface AgentSend {
  /** The instruction may have reached the agent. */
  readonly sent: boolean
  /**
   * Save the mark, with what is already known of the run. Call it right before
   * the hand-over. Rejects when it could not be saved: send nothing then.
   */
  begin(output?: Record<string, unknown>): Promise<void>
  /** The engine answered that it did not take the instruction. */
  withdraw(): void
  /**
   * Try again within this run while nothing was sent and the task has retries
   * left. The result it ends on is final.
   */
  untilSent(tryOnce: (tryNo: number) => Promise<TaskExecutorResult>): Promise<TaskExecutorResult>
  /** Keep the finished work's output while the closing steps still run. */
  keep(output: Record<string, unknown>): Promise<void>
  /** Do one closing step, again while the task has retries left. Never the agent's work. */
  finish<T>(step: () => Promise<T>): Promise<T>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRetryableResult(result: TaskExecutorResult): boolean {
  return result.retryable !== false && isRetryableTerminalReason(result.terminalReason)
}

function failure(error: unknown): TaskExecutorResult {
  return { success: false, error: errorText(error) }
}

/** A failure the scheduler must not answer with another run. */
function final(result: TaskExecutorResult): TaskExecutorResult {
  return result.success || !isRetryableResult(result) ? result : { ...result, retryable: false }
}

/** The agent finished, and keeping what it did failed for good. A person takes it from here. */
export function resultNotSaved(
  error: unknown,
  output: Record<string, unknown> | undefined
): TaskExecutorResult {
  return {
    success: false,
    terminalReason: "result-not-saved",
    error: `The work finished, but its result could not be saved: ${errorText(error)}`,
    ...(output ? { output } : {}),
  }
}

/**
 * Run an executor that makes an agent work. A failure after the instruction
 * was sent is final, whether it was returned or thrown.
 */
export async function runWithAgentSend(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal,
  run: (send: AgentSend) => Promise<TaskExecutorResult>
): Promise<TaskExecutorResult> {
  const home = schedulerDb.pinned()
  let sent = false
  const checkpoint = (output: Record<string, unknown> = {}) =>
    home.checkpointExecution(execution, { ...output, promptSent: true })
  const send: AgentSend = {
    get sent() {
      return sent
    },
    async begin(output) {
      if (sent) return
      if (!(await checkpoint(output))) throw new Error("This run is no longer the task's own")
      sent = true
    },
    withdraw() {
      sent = false
    },
    async untilSent(tryOnce) {
      const tried: { count: number; last?: TaskExecutorResult } = { count: 0 }
      const retry = createTaskStepRetry(task.config, execution.retryAttempt, signal)
      try {
        await retry(async () => {
          const result = await tryOnce(++tried.count).catch(failure)
          tried.last = result
          if (!result.success && !sent && isRetryableResult(result)) throw new Error(result.error)
        })
      } catch (error) {
        // Out of retries, or stopped while waiting for the next one.
        if (!tried.last) throw error
      }
      return final(tried.last!)
    },
    async keep(output) {
      await checkpoint(output)
    },
    async finish(step) {
      // The work is done: saving it does not use up the task's time limit.
      const releaseClock = holdExecutionClock(signal)
      try {
        // Work that was finished when a stop came in is still kept.
        return signal.aborted
          ? await step()
          : await createTaskStepRetry(task.config, execution.retryAttempt, signal)(step)
      } finally {
        releaseClock()
      }
    },
  }
  try {
    const result = await run(send)
    return sent ? final(result) : result
  } catch (error) {
    if (!sent) throw error
    return final(failure(error))
  }
}
