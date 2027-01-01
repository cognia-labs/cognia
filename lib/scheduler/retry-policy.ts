/** How often a failed task is tried again when nobody said. */
import { computeBackoffDelay } from "@cognia/primitives"
import { sleepUnlessAborted } from "@/lib/network/http-retry"
import {
  DEFAULT_EXECUTION_CONFIG,
  type ScheduledTaskType,
  type TaskExecutionConfig,
} from "@/types/scheduler"

/**
 * A retry of a workflow or a script does every step again, the writes to other
 * systems included. That has to be asked for.
 */
export function defaultMaxRetries(type: ScheduledTaskType): number {
  return type === "workflow" || type === "script" ? 0 : DEFAULT_EXECUTION_CONFIG.maxRetries
}

export function taskRetryDelay(config: TaskExecutionConfig, attempt: number, rng?: () => number) {
  return computeBackoffDelay(attempt, {
    baseDelayMs: config.retryDelay,
    maxDelayMs: config.maxRetryDelay || 60_000,
    jitter: { kind: "ratio", ratio: 0.25, rng },
  })
}

export function createTaskStepRetry(
  config: TaskExecutionConfig,
  attempt: number,
  signal: AbortSignal
) {
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    for (;;) {
      signal.throwIfAborted()
      try {
        return await operation()
      } catch (error) {
        if (attempt >= config.maxRetries) throw error
        await sleepUnlessAborted(taskRetryDelay(config, attempt++), signal)
      }
    }
  }
}
