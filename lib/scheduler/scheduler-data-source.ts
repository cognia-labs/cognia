import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  TaskExecution,
  TaskExecutionTriggerSource,
  TaskFilter,
  TaskStatistics,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import { transport } from "@/lib/tauri"
import { getEffectiveSchedulerHostTarget } from "./scheduler-host-target"
import { schedulerDb } from "./scheduler-db"
import { resolveTaskWorkspace } from "./task-workspace-binding"
import type {
  CancelExecutionOutcome,
  ResendNotificationOutcome,
  UpdateTaskOptions,
} from "./task-scheduler"

async function loadTaskScheduler() {
  const { getTaskScheduler } = await import("./task-scheduler")
  return getTaskScheduler()
}

export interface SchedulerDataSource {
  readonly host: "local" | "remote"
  /** `authorization`: the local person is creating this task themselves. */
  createTask(
    input: CreateScheduledTaskInput,
    authorization?: LocalPersonRun
  ): Promise<ScheduledTask>
  updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    taskType?: string,
    options?: UpdateTaskOptions
  ): Promise<ScheduledTask | null>
  deleteTask(taskId: string, taskType?: string): Promise<boolean>
  getTask(taskId: string): Promise<ScheduledTask | null>
  pauseTask(taskId: string, taskType?: string): Promise<boolean>
  /** `authorization`: the local person is turning this task on themselves. */
  resumeTask(taskId: string, taskType?: string, authorization?: LocalPersonRun): Promise<boolean>
  runTaskNow(
    taskId: string,
    options?: { triggerSource?: TaskExecutionTriggerSource; taskType?: string }
  ): Promise<TaskExecution | null>
  backfillTask(taskId: string, range: { start: Date; end: Date }): Promise<TaskExecution[]>
  skipNextOccurrence(taskId: string): Promise<ScheduledTask | null>
  rescheduleNextOccurrence(taskId: string, runAt: Date): Promise<ScheduledTask | null>
  listTasks(filter?: TaskFilter): Promise<ScheduledTask[]>
  getTaskExecutions(
    taskId: string,
    limit?: number,
    beforeStartedAt?: string,
    taskType?: string
  ): Promise<TaskExecution[]>
  getStatistics(): Promise<TaskStatistics>
  getRecentExecutions(limit?: number): Promise<TaskExecution[]>
  getUpcomingTasks(limit?: number): Promise<ScheduledTask[]>
  exportTasks(taskIds?: string[]): Promise<{
    version: number
    exportedAt: string
    tasks: ScheduledTask[]
  }>
  importTasks(
    data: { version: number; tasks: ScheduledTask[] },
    mode?: "merge" | "replace"
  ): Promise<{ imported: number; skipped: number; errors: string[] }>
  cleanupOldExecutions(maxAgeDays: number): Promise<number>
  /**
   * Stop a run that is currently executing.
   *
   * Answers an outcome rather than a boolean because "no" has several
   * meanings the caller has to be able to tell apart, including the one this
   * interface introduces: a remote schedule cannot be reached for cancellation
   * at all yet, and saying so is different from saying the run had finished.
   */
  cancelExecution(executionId: string): Promise<CancelExecutionOutcome>
  /** Resend notification(s) for an already-settled execution without re-running it. */
  resendExecutionNotification(
    executionId: string,
    options?: { failedOnly?: boolean }
  ): Promise<ResendNotificationOutcome>
}

class LocalSchedulerDataSource implements SchedulerDataSource {
  readonly host = "local" as const

  async createTask(input: CreateScheduledTaskInput, localAuthorization?: LocalPersonRun) {
    // The UI boundary, and the only place "the workspace on screen" is a
    // legitimate fallback. `createTask` itself still resolves the creating
    // conversation's workspace for the callers that bypass this one (the
    // workflow node, an interval `/loop`) — see `resolveTaskWorkspace`.
    return (await loadTaskScheduler()).createTask(
      {
        ...input,
        projectId: await resolveTaskWorkspace(input),
        // Said even when the answer is `undefined`: an unattributed row IS the
        // resolved answer here, and without this the scheduler would repeat the
        // same main-database lookup under a second timeout budget.
        workspaceResolved: true,
      },
      { localAuthorization }
    )
  }

  async updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    _taskType?: string,
    options?: UpdateTaskOptions
  ) {
    return (await loadTaskScheduler()).updateTask(taskId, input, options)
  }

  async deleteTask(taskId: string) {
    return (await loadTaskScheduler()).deleteTask(taskId)
  }

  async getTask(taskId: string) {
    return (await loadTaskScheduler()).getTask(taskId)
  }

  async pauseTask(taskId: string) {
    return (await loadTaskScheduler()).pauseTask(taskId)
  }

  async resumeTask(taskId: string, _taskType?: string, localAuthorization?: LocalPersonRun) {
    return (await loadTaskScheduler()).resumeTask(taskId, { localAuthorization })
  }

  async runTaskNow(taskId: string, options?: { triggerSource?: TaskExecutionTriggerSource }) {
    return (await loadTaskScheduler()).runTaskNow(taskId, options)
  }

  async backfillTask(taskId: string, range: { start: Date; end: Date }) {
    return (await loadTaskScheduler()).backfillTask(taskId, range)
  }

  async skipNextOccurrence(taskId: string) {
    return (await loadTaskScheduler()).skipNextOccurrence(taskId)
  }

  async rescheduleNextOccurrence(taskId: string, runAt: Date) {
    return (await loadTaskScheduler()).rescheduleNextOccurrence(taskId, runAt)
  }

  listTasks(filter?: TaskFilter) {
    return filter && Object.keys(filter).length > 0
      ? schedulerDb.getFilteredTasks(filter)
      : schedulerDb.getAllTasks()
  }

  getTaskExecutions(taskId: string, limit = 50, beforeStartedAt?: string) {
    return schedulerDb.getTaskExecutions(taskId, limit, beforeStartedAt)
  }

  getStatistics() {
    return schedulerDb.getStatistics()
  }

  getRecentExecutions(limit = 50) {
    return schedulerDb.getRecentExecutions(limit)
  }

  getUpcomingTasks(limit = 10) {
    return schedulerDb.getUpcomingTasks(limit)
  }

  async exportTasks(taskIds?: string[]) {
    return (await loadTaskScheduler()).exportTasks(taskIds)
  }

  async importTasks(
    data: { version: number; tasks: ScheduledTask[] },
    mode: "merge" | "replace" = "merge"
  ) {
    return (await loadTaskScheduler()).importTasks(data, mode)
  }

  cleanupOldExecutions(maxAgeDays: number) {
    return schedulerDb.cleanupOldExecutions(maxAgeDays)
  }

  async cancelExecution(executionId: string) {
    return (await loadTaskScheduler()).cancelExecution(executionId)
  }

  async resendExecutionNotification(executionId: string, options?: { failedOnly?: boolean }) {
    return (await loadTaskScheduler()).resendExecutionNotification(executionId, options)
  }
}

type TaskWire = Omit<
  ScheduledTask,
  "createdAt" | "updatedAt" | "lastRunAt" | "nextRunAt" | "lastTerminalAt" | "endAt"
> & {
  createdAt: string | Date
  updatedAt: string | Date
  lastRunAt?: string | Date
  nextRunAt?: string | Date
  lastTerminalAt?: string | Date
  endAt?: string | Date
}

type ExecutionWire = Omit<
  TaskExecution,
  "startedAt" | "completedAt" | "scheduledFor" | "retryScheduledAt" | "logs"
> & {
  startedAt: string | Date
  completedAt?: string | Date
  scheduledFor?: string | Date
  retryScheduledAt?: string | Date
  logs: Array<Omit<TaskExecution["logs"][number], "timestamp"> & { timestamp: string | Date }>
}

function date(value: string | Date | undefined): Date | undefined {
  return value === undefined ? undefined : value instanceof Date ? value : new Date(value)
}

function hydrateTask(task: TaskWire): ScheduledTask {
  const trigger = task.trigger as ScheduledTask["trigger"] & {
    runAt?: string | Date
    nextRunOverride?: { runAt: string | Date; replacesSlot?: string | Date }
  }
  const hydratedOverrideRunAt = trigger.nextRunOverride
    ? date(trigger.nextRunOverride.runAt)
    : undefined
  return {
    ...task,
    trigger: {
      ...trigger,
      runAt: date(trigger.runAt),
      ...(hydratedOverrideRunAt
        ? {
            nextRunOverride: {
              runAt: hydratedOverrideRunAt,
              ...(trigger.nextRunOverride?.replacesSlot
                ? { replacesSlot: date(trigger.nextRunOverride.replacesSlot) }
                : {}),
            },
          }
        : { nextRunOverride: undefined }),
    } as ScheduledTask["trigger"],
    createdAt: date(task.createdAt)!,
    updatedAt: date(task.updatedAt)!,
    lastRunAt: date(task.lastRunAt),
    nextRunAt: date(task.nextRunAt),
    lastTerminalAt: date(task.lastTerminalAt),
    endAt: date(task.endAt),
  } as ScheduledTask
}

function hydrateExecution(execution: ExecutionWire): TaskExecution {
  return {
    ...execution,
    startedAt: date(execution.startedAt)!,
    completedAt: date(execution.completedAt),
    scheduledFor: date(execution.scheduledFor),
    retryScheduledAt: date(execution.retryScheduledAt),
    logs: execution.logs.map((entry) => ({
      ...entry,
      timestamp: date(entry.timestamp)!,
    })),
  } as TaskExecution
}

/**
 * Whether a transport failure means "this host does not know that command".
 *
 * Matched on the message because the bridge does not carry a typed code for it.
 * Deliberately narrow: anything else is rethrown, since reporting a dropped
 * connection as "unsupported" would send the user looking at the wrong machine.
 */
export function isUnknownCommandError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /unknown (desktop-write )?command|unsupported command|method not found/i.test(message)
}

class RemoteSchedulerDataSource implements SchedulerDataSource {
  readonly host = "remote" as const

  async createTask(
    input: CreateScheduledTaskInput,
    authorization?: LocalPersonRun
  ): Promise<ScheduledTask> {
    const task = await transport.call<TaskWire>("scheduled_task_create", {
      input,
      taskType: input.type,
      ...(authorization ? { source: "user" } : {}),
    })
    return hydrateTask(task)
  }

  async updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    taskType?: string,
    options?: UpdateTaskOptions
  ): Promise<ScheduledTask | null> {
    const task = await transport.call<TaskWire | null>("scheduled_task_update", {
      taskId,
      input,
      taskType,
      ...(options?.source === "user" ? { source: "user" } : {}),
    })
    return task ? hydrateTask(task) : null
  }

  deleteTask(taskId: string, taskType?: string): Promise<boolean> {
    return transport.call("scheduled_task_delete", { taskId, taskType })
  }

  async getTask(taskId: string): Promise<ScheduledTask | null> {
    const task = await transport.call<TaskWire | null>("scheduled_task_get", { taskId })
    return task ? hydrateTask(task) : null
  }

  pauseTask(taskId: string, taskType?: string): Promise<boolean> {
    return transport.call("scheduled_task_pause", { taskId, taskType })
  }

  resumeTask(taskId: string, taskType?: string, authorization?: LocalPersonRun): Promise<boolean> {
    return transport.call("scheduled_task_resume", {
      taskId,
      taskType,
      ...(authorization ? { source: "user" } : {}),
    })
  }

  async runTaskNow(
    taskId: string,
    options?: { triggerSource?: TaskExecutionTriggerSource; taskType?: string }
  ): Promise<TaskExecution | null> {
    const execution = await transport.call<ExecutionWire | null>("scheduled_task_run_now", {
      taskId,
      triggerSource: options?.triggerSource,
      taskType: options?.taskType,
    })
    return execution ? hydrateExecution(execution) : null
  }

  async backfillTask(taskId: string, range: { start: Date; end: Date }): Promise<TaskExecution[]> {
    const rows = await transport.call<ExecutionWire[]>("scheduled_task_backfill", {
      taskId,
      start: range.start.toISOString(),
      end: range.end.toISOString(),
    })
    return rows.map(hydrateExecution)
  }

  async skipNextOccurrence(taskId: string): Promise<ScheduledTask | null> {
    try {
      const task = await transport.call<TaskWire | null>("scheduled_task_skip_next", { taskId })
      return task ? hydrateTask(task) : null
    } catch (error) {
      if (isUnknownCommandError(error)) {
        throw new Error("The paired host does not support skipping a single occurrence yet")
      }
      throw error
    }
  }

  async rescheduleNextOccurrence(taskId: string, runAt: Date): Promise<ScheduledTask | null> {
    try {
      const task = await transport.call<TaskWire | null>("scheduled_task_reschedule_next", {
        taskId,
        runAt: runAt.toISOString(),
      })
      return task ? hydrateTask(task) : null
    } catch (error) {
      if (isUnknownCommandError(error)) {
        throw new Error("The paired host does not support rescheduling a single occurrence yet")
      }
      throw error
    }
  }

  async listTasks(filter?: TaskFilter): Promise<ScheduledTask[]> {
    const rows = await transport.call<TaskWire[]>("scheduled_task_list", { filter })
    return rows.map(hydrateTask)
  }

  async getTaskExecutions(
    taskId: string,
    limit = 50,
    beforeStartedAt?: string,
    taskType?: string
  ): Promise<TaskExecution[]> {
    const rows = await transport.call<ExecutionWire[]>("scheduled_task_runs", {
      taskId,
      limit,
      beforeStartedAt,
      taskType,
    })
    return rows.map(hydrateExecution)
  }

  getStatistics(): Promise<TaskStatistics> {
    return transport.call("scheduled_task_statistics")
  }

  async getRecentExecutions(limit = 50): Promise<TaskExecution[]> {
    const rows = await transport.call<ExecutionWire[]>("scheduled_task_runs", { limit })
    return rows.map(hydrateExecution)
  }

  async getUpcomingTasks(limit = 10): Promise<ScheduledTask[]> {
    const rows = await transport.call<TaskWire[]>("scheduled_task_upcoming", { limit })
    return rows.map(hydrateTask)
  }

  async exportTasks(taskIds?: string[]) {
    const value = await transport.call<{
      version: number
      exportedAt: string
      tasks: TaskWire[]
    }>("scheduled_task_export", { taskIds })
    return { ...value, tasks: value.tasks.map(hydrateTask) }
  }

  importTasks(
    data: { version: number; tasks: ScheduledTask[] },
    mode: "merge" | "replace" = "merge"
  ): Promise<{ imported: number; skipped: number; errors: string[] }> {
    return transport.call("scheduled_task_import", { data, mode })
  }

  cleanupOldExecutions(maxAgeDays: number): Promise<number> {
    return transport.call("scheduled_task_cleanup", { maxAgeDays })
  }

  /**
   * Ask the paired host to stop one of its runs.
   *
   * The abort controller lives in the process running the execution, so this
   * is a request rather than an action, and the host's own outcome is returned
   * verbatim. That matters: `already-settled` and `not-owned-here` are answers
   * only the owning host can give, and flattening them into a local guess is
   * how a user ends up watching a run they believe they stopped.
   */
  async cancelExecution(executionId: string): Promise<CancelExecutionOutcome> {
    try {
      return await transport.call<CancelExecutionOutcome>("scheduled_task_cancel_run", {
        runId: executionId,
      })
    } catch (error) {
      // A paired host on an older build has no such command, and its refusal
      // arrives as a transport error rather than an outcome. Reported as
      // `unsupported-on-remote` so the user is told the other machine cannot do
      // this, not that their run had finished or that the network failed.
      if (isUnknownCommandError(error)) {
        return { cancelled: false, reason: "unsupported-on-remote" }
      }
      throw error
    }
  }

  async resendExecutionNotification(
    executionId: string,
    options?: { failedOnly?: boolean }
  ): Promise<ResendNotificationOutcome> {
    try {
      return await transport.call<ResendNotificationOutcome>("scheduled_task_resend_notification", {
        runId: executionId,
        failedOnly: options?.failedOnly,
      })
    } catch (error) {
      if (isUnknownCommandError(error)) {
        return { ok: false, reason: "unsupported-on-remote" }
      }
      throw error
    }
  }
}

const localDataSource = new LocalSchedulerDataSource()
/** The paired host's schedule, whichever one the scheduler page is set to show. */
export const pairedSchedulerDataSource: SchedulerDataSource = new RemoteSchedulerDataSource()

/**
 * The data source for the schedule the UI currently manages: the paired /
 * remote host's (through the `scheduled_task_*` RPCs) or this device's own
 * (`TaskScheduler`) — see `scheduler-host-target.ts` for how the target is
 * chosen. `host` on the returned source tells callers which one they got.
 */
export function getSchedulerDataSource(): SchedulerDataSource {
  return getEffectiveSchedulerHostTarget() === "paired"
    ? pairedSchedulerDataSource
    : localDataSource
}
