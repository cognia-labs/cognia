/** How often a failed task is tried again when nobody said. */
import { DEFAULT_EXECUTION_CONFIG, type ScheduledTaskType } from "@/types/scheduler"

/**
 * A retry of a workflow task is a new run that does every step again, the
 * writes to other systems included. That has to be asked for.
 */
export function defaultMaxRetries(type: ScheduledTaskType): number {
  return type === "workflow" ? 0 : DEFAULT_EXECUTION_CONFIG.maxRetries
}
