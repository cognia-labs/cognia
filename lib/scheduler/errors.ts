/**
 * Scheduler Error Types
 * Structured error class with error codes for the scheduler module
 */

export type SchedulerErrorCode =
  | "INIT_FAILED"
  | "TIMING_DRIVER_FAILED"
  | "TASK_NOT_FOUND"
  | "EXECUTOR_NOT_FOUND"
  | "EXECUTION_TIMEOUT"
  | "EXECUTION_FAILED"
  | "EXECUTION_CANCELLED"
  | "CONCURRENT_EXECUTION"
  | "INVALID_CRON"
  | "INVALID_TRIGGER"
  | "INVALID_TIMEZONE"
  | "DB_ERROR"
  | "NOTIFICATION_FAILED"
  | "WEBHOOK_FAILED"
  | "SCRIPT_VALIDATION_FAILED"
  | "PLUGIN_HANDLER_NOT_FOUND"
  | "DEPRECATED_TASK_TYPE"
  | "NEEDS_APPROVAL"
  | "APPROVAL_CANCELLED"
  | "RETIRED_MAINTENANCE_TASK"
  | "MAINTENANCE_IDENTITY_COLLISION"
  | "SCHEDULE_FAILED"
  | "TASK_SAVED_NOT_SCHEDULED"
  | "TASK_QUOTA_REACHED"
  | "SSH_WORKSPACE_UNSCHEDULABLE"
  | "UNKNOWN"

export class SchedulerError extends Error {
  readonly code: SchedulerErrorCode
  readonly details?: Record<string, unknown>

  constructor(
    code: SchedulerErrorCode,
    message: string,
    details?: Record<string, unknown>,
    cause?: Error
  ) {
    super(message)
    this.name = "SchedulerError"
    this.code = code
    this.details = details
    if (cause) {
      this.cause = cause
    }
  }

  static timingDriverFailed(operation: string, error: unknown): SchedulerError {
    const cause = error instanceof Error ? error : new Error(String(error))
    return new SchedulerError(
      "TIMING_DRIVER_FAILED",
      `Native scheduler ${operation} failed: ${cause.message}`,
      { operation },
      cause
    )
  }

  static taskNotFound(taskId: string): SchedulerError {
    return new SchedulerError("TASK_NOT_FOUND", `Task not found: ${taskId}`, { taskId })
  }

  static invalidTrigger(message: string, details?: Record<string, unknown>): SchedulerError {
    return new SchedulerError("INVALID_TRIGGER", message, details)
  }

  static invalidCron(expression: string, reason?: string): SchedulerError {
    return new SchedulerError(
      "INVALID_CRON",
      reason
        ? `Invalid cron expression "${expression}": ${reason}`
        : `Invalid cron expression: ${expression}`,
      { expression, reason }
    )
  }

  static invalidTimezone(timezone: string): SchedulerError {
    return new SchedulerError("INVALID_TIMEZONE", `Invalid timezone: ${timezone}`, { timezone })
  }

  static executorNotFound(taskType: string): SchedulerError {
    return new SchedulerError(
      "EXECUTOR_NOT_FOUND",
      `No executor registered for task type: ${taskType}`,
      { taskType }
    )
  }

  static deprecatedTaskType(taskType: string): SchedulerError {
    return new SchedulerError(
      "DEPRECATED_TASK_TYPE",
      `Task type "${taskType}" is deprecated and cannot be created; use "chat" instead`,
      { taskType }
    )
  }

  static executionTimeout(taskName: string, timeoutMs: number): SchedulerError {
    return new SchedulerError("EXECUTION_TIMEOUT", `Execution timed out after ${timeoutMs}ms`, {
      taskName,
      timeoutMs,
    })
  }

  /** Raised when a running execution is aborted by lifecycle or overlap policy. */
  static executionCancelled(
    taskName: string,
    reason:
      | "overlap-cancelled"
      | "scheduler-stopped"
      | "task-deleted"
      | "owned-elsewhere"
      | "user-cancelled" = "overlap-cancelled"
  ): SchedulerError {
    return new SchedulerError(
      "EXECUTION_CANCELLED",
      reason === "scheduler-stopped"
        ? "Execution cancelled because the scheduler stopped"
        : reason === "task-deleted"
          ? "Execution cancelled because the task was deleted"
          : reason === "owned-elsewhere"
            ? "Execution cancelled for host transfer"
            : reason === "user-cancelled"
              ? "Execution cancelled on request"
              : "Execution cancelled by a newer start (cancel-previous overlap policy)",
      { taskName, reason }
    )
  }

  /**
   * A run that stopped because nobody was there to approve it (terminal
   * reason `needs-approval`). Handed to `onScheduledTaskError` instead of a
   * bare `Error`, so a plugin can tell "waiting on a person" from "broken" by
   * `code` and read what was refused from `details`.
   */
  static needsApproval(
    taskName: string,
    summary: string,
    output?: Record<string, unknown>
  ): SchedulerError {
    return new SchedulerError("NEEDS_APPROVAL", summary, {
      taskName,
      terminalReason: "needs-approval",
      ...(Array.isArray(output?.needsApproval) ? { needsApproval: output.needsApproval } : {}),
      ...(output?.workspaceTrust ? { workspaceTrust: output.workspaceTrust } : {}),
    })
  }

  /**
   * A create whose task could not be armed, undone: nothing was saved, so a
   * retry creates the task once.
   */
  static scheduleFailed(taskName: string, error: unknown): SchedulerError {
    const cause = error instanceof Error ? error : new Error(String(error))
    return new SchedulerError(
      "SCHEDULE_FAILED",
      `Task "${taskName}" was not created: it could not be scheduled (${cause.message}). Nothing was saved.`,
      { taskName },
      cause
    )
  }

  /**
   * A create whose task could not be armed AND could not be undone. The row
   * exists and is active, so the next scheduler start arms it; a caller that
   * retried would schedule the work twice.
   */
  /** `owned` tasks belong to the source already, which is all it may have. */
  static taskQuotaReached(source: string, owned: number, limit: number): SchedulerError {
    return new SchedulerError(
      "TASK_QUOTA_REACHED",
      `This ${source} already owns ${owned} scheduled tasks, which is the configured limit of ${limit}.`,
      { source, owned, limit }
    )
  }

  static taskSavedNotScheduled(taskId: string, taskName: string, error: unknown): SchedulerError {
    const cause = error instanceof Error ? error : new Error(String(error))
    return new SchedulerError(
      "TASK_SAVED_NOT_SCHEDULED",
      `Task "${taskName}" was saved as ${taskId} but could not be scheduled (${cause.message}). ` +
        "It is armed the next time the scheduler starts. Do not create it again.",
      { taskId, taskName },
      cause
    )
  }

  static initFailed(reason: string, cause?: Error): SchedulerError {
    return new SchedulerError(
      "INIT_FAILED",
      `Scheduler initialization failed: ${reason}`,
      undefined,
      cause
    )
  }

  static dbError(operation: string, cause?: Error): SchedulerError {
    return new SchedulerError(
      "DB_ERROR",
      `Database operation failed: ${operation}`,
      { operation },
      cause
    )
  }

  static webhookFailed(url: string, status?: number, cause?: Error): SchedulerError {
    return new SchedulerError(
      "WEBHOOK_FAILED",
      `Webhook notification failed for ${url}`,
      { url, status },
      cause
    )
  }
}

export class SchedulerApprovalCancelledError extends SchedulerError {
  constructor() {
    super("APPROVAL_CANCELLED", "Scheduler approval cancelled")
    this.name = "AbortError"
  }
}

export function backfillErrorKey(message: string) {
  const reason = message.replace(/^(?:SchedulerError|Error): /, "")
  if (reason === "backfill_task_changed" || reason.startsWith("Task not found:"))
    return "backfill.taskChanged"
  if (reason === "backfill_future_slots" || reason === "Backfill cannot run future slots")
    return "backfill.endMustBePast"
  if (
    reason === "backfill_unsupported_trigger" ||
    reason === "Backfill supports cron and interval triggers only"
  )
    return "backfill.unsupportedTrigger"
  return undefined
}
