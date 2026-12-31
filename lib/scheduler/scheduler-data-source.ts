import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  TaskExecution,
  TaskExecutionTriggerSource,
  TaskFilter,
  TaskStatistics,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import type { TaskActionTarget, TaskOccurrenceTarget } from "./task-revision"
import type { BackfillRange, BackfillSlot } from "./backfill"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import { transport } from "@/lib/tauri"
import {
  createInteractiveApprovalScope,
  InteractiveApprovalRequiredError,
} from "@/lib/tauri/interactive-approval"
import { authorizeWithHostPrompt } from "@/lib/plugin/lifecycle/host-approval-prompt"
import {
  getRuntimeTargetContextRevision,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  getEffectiveSchedulerHostTarget,
  schedulerManagementIdentity,
  subscribeSchedulerManagement,
} from "./scheduler-host-target"
import { applyRunDelta, selectRunWindow, type RunSnapshotPage } from "./run-snapshot"
import { unifiedKindForTaskType } from "@/types/scheduler/unified"
import { schedulerDb, type ExecutionReadOptions } from "./scheduler-db"
import { withLocalScheduler, type LocalScheduler } from "./local-scheduler"
import { SchedulerApprovalCancelledError } from "./errors"
import { hydrateTask, type TaskWire, type TaskVersion } from "./task-import"
import { resolveTaskWorkspace } from "./task-workspace-binding"
import { taskCancelTargetWire, taskRunTargetWire, type ManualRunActionTarget } from "./task-wire"
import type {
  CancelExecutionOutcome,
  ResendNotificationOutcome,
  UpdateTaskOptions,
} from "./task-scheduler"

export type ScheduledResendOptions = NonNullable<
  Parameters<LocalScheduler["resendExecutionNotification"]>[1]
>

export type DeleteInteraction = "interactive" | "unattended"

type RunReadOptions = Pick<ExecutionReadOptions, "receiptOnly">

export interface ScheduledRunRequest {
  triggerSource?: TaskExecutionTriggerSource
  taskType?: string
  requestId?: string
  target?: ManualRunActionTarget
}

export async function readLocalSchedulerRuns(
  read: (home: typeof schedulerDb) => Promise<TaskExecution[]>
) {
  const home = schedulerDb.pinned()
  const runs = await home.resolveExecutionDeliveries(await read(home))
  if (!home.isActive()) throw new Error("The scheduler account changed")
  return runs
}

export interface SchedulerDataSource {
  readonly host: "local" | "remote"
  /** `authorization`: the local person is creating this task themselves. */
  createTask(
    input: CreateScheduledTaskInput,
    beforeDispatch?: () => void,
    authorization?: LocalPersonRun
  ): Promise<ScheduledTask>
  updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    taskType?: string,
    options?: UpdateTaskOptions
  ): Promise<ScheduledTask | null>
  deleteTask(
    taskId: string,
    taskType?: string,
    beforeDispatch?: () => void,
    target?: TaskActionTarget,
    interaction?: DeleteInteraction
  ): Promise<boolean>
  getTask(taskId: string): Promise<ScheduledTask | null>
  pauseTask(taskId: string, taskType?: string, target?: TaskActionTarget): Promise<boolean>
  /** `authorization`: the local person is turning this task on themselves. */
  resumeTask(
    taskId: string,
    taskType?: string,
    target?: TaskActionTarget,
    authorization?: LocalPersonRun
  ): Promise<boolean>
  runTaskNow(
    taskId: string,
    options?: ScheduledRunRequest,
    beforeDispatch?: () => void
  ): Promise<TaskExecution | null>
  previewBackfill(taskId: string, range: BackfillRange): Promise<BackfillSlot[]>
  backfillTask(taskId: string, range: BackfillRange): Promise<TaskExecution[]>
  skipNextOccurrence(taskId: string, target?: TaskOccurrenceTarget): Promise<ScheduledTask | null>
  rescheduleNextOccurrence(
    taskId: string,
    runAt: Date,
    target?: TaskOccurrenceTarget
  ): Promise<ScheduledTask | null>
  listTasks(filter?: TaskFilter): Promise<ScheduledTask[]>
  getTaskExecutions(
    taskId: string,
    limit?: number,
    beforeStartedAt?: string,
    taskType?: string,
    beforeId?: string
  ): Promise<TaskExecution[]>
  getExecution(executionId: string, options?: RunReadOptions): Promise<TaskExecution | null>
  getRunSnapshot?(limit: number, since?: number): Promise<TaskExecution[]>
  getExecutionsSince(since: Date): Promise<TaskExecution[]>
  getRecentExecutionsMatching(
    ownsTaskType: (type: string) => boolean,
    limit: number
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
    mode?: "merge" | "replace",
    expectedTaskVersions?: TaskVersion[]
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
  cancelExecution(
    executionId: string,
    expectedTaskId?: string,
    expectedRunRevision?: string | null
  ): Promise<CancelExecutionOutcome>
  /** Resend notification(s) for an already-settled execution without re-running it. */
  resendExecutionNotification(
    executionId: string,
    options?: ScheduledResendOptions
  ): Promise<ResendNotificationOutcome>
}

class LocalSchedulerDataSource implements SchedulerDataSource {
  readonly host = "local" as const

  async createTask(
    input: CreateScheduledTaskInput,
    beforeDispatch?: () => void,
    localAuthorization?: LocalPersonRun
  ) {
    // The UI boundary, and the only place "the workspace on screen" is a
    // legitimate fallback. `createTask` itself still resolves the creating
    // conversation's workspace for the callers that bypass this one (the
    // workflow node, an interval `/loop`) — see `resolveTaskWorkspace`.
    const home = schedulerDb.pinned()
    const projectId = input.workspaceResolved ? input.projectId : await resolveTaskWorkspace(input)
    return withLocalScheduler(
      (scheduler) =>
        scheduler.createTask(
          {
            ...input,
            projectId,
            // Said even when the answer is `undefined`: an unattributed row IS the
            // resolved answer here, and without this the scheduler would repeat the
            // same main-database lookup under a second timeout budget.
            workspaceResolved: true,
          },
          { localAuthorization, quota: input.createdBy?.kind }
        ),
      home,
      beforeDispatch
    )
  }

  async updateTask(
    taskId: string,
    input: UpdateScheduledTaskInput,
    _taskType?: string,
    options?: UpdateTaskOptions
  ) {
    return withLocalScheduler((scheduler) => scheduler.updateTask(taskId, input, options))
  }

  async deleteTask(
    taskId: string,
    _taskType?: string,
    beforeDispatch?: () => void,
    target?: TaskActionTarget
  ) {
    return withLocalScheduler(
      (scheduler) => scheduler.deleteTask(taskId, target),
      undefined,
      beforeDispatch
    )
  }

  async getTask(taskId: string) {
    return withLocalScheduler((scheduler) => scheduler.getTask(taskId))
  }

  async pauseTask(taskId: string, _taskType?: string, target?: TaskActionTarget) {
    return withLocalScheduler((scheduler) => scheduler.pauseTask(taskId, target))
  }

  async resumeTask(
    taskId: string,
    _taskType?: string,
    target?: TaskActionTarget,
    localAuthorization?: LocalPersonRun
  ) {
    return withLocalScheduler((scheduler) =>
      scheduler.resumeTask(taskId, target, { localAuthorization })
    )
  }

  async runTaskNow(taskId: string, options?: ScheduledRunRequest, beforeDispatch?: () => void) {
    const { triggerSource, requestId, target } = options ?? {}
    return withLocalScheduler(
      (scheduler) => scheduler.runTaskNow(taskId, { triggerSource, requestId, ...target }),
      undefined,
      beforeDispatch
    )
  }

  async previewBackfill(taskId: string, range: BackfillRange) {
    return withLocalScheduler((scheduler) => scheduler.previewBackfill(taskId, range))
  }

  async backfillTask(taskId: string, range: BackfillRange) {
    return withLocalScheduler((scheduler) => scheduler.backfillTask(taskId, range))
  }

  async skipNextOccurrence(taskId: string, target?: TaskOccurrenceTarget) {
    return withLocalScheduler((scheduler) => scheduler.skipNextOccurrence(taskId, target))
  }

  async rescheduleNextOccurrence(taskId: string, runAt: Date, target?: TaskOccurrenceTarget) {
    return withLocalScheduler((scheduler) =>
      scheduler.rescheduleNextOccurrence(taskId, runAt, target)
    )
  }

  listTasks(filter?: TaskFilter) {
    return filter && Object.keys(filter).length > 0
      ? schedulerDb.getFilteredTasks(filter)
      : schedulerDb.getAllTasks()
  }

  async getExecution(executionId: string, options?: RunReadOptions) {
    const [run] = await readLocalSchedulerRuns(async (home) => {
      const row = await home.getExecution(executionId, { includePendingStarts: true, ...options })
      return row ? [row] : []
    })
    return run ?? null
  }

  getRecentExecutionsMatching(ownsTaskType: (type: string) => boolean, limit: number) {
    return readLocalSchedulerRuns((home) => home.getRecentExecutionsMatching(ownsTaskType, limit))
  }

  getExecutionsSince(since: Date) {
    return readLocalSchedulerRuns((home) =>
      home.getExecutionsSinceMatching(() => true, since.toISOString())
    )
  }

  getTaskExecutions(
    taskId: string,
    limit = 50,
    beforeStartedAt?: string,
    _taskType?: string,
    beforeId?: string
  ) {
    return readLocalSchedulerRuns((home) =>
      home.getTaskExecutions(taskId, limit, beforeStartedAt, beforeId)
    )
  }

  getStatistics() {
    return schedulerDb.getStatistics()
  }

  getRecentExecutions(limit = 50) {
    return readLocalSchedulerRuns((home) => home.getRecentExecutions(limit))
  }

  getUpcomingTasks(limit = 10) {
    return schedulerDb.getUpcomingTasks(limit)
  }

  async exportTasks(taskIds?: string[]) {
    return withLocalScheduler((scheduler) => scheduler.exportTasks(taskIds))
  }

  async importTasks(
    data: { version: number; tasks: ScheduledTask[] },
    mode: "merge" | "replace" = "merge",
    expectedTaskVersions?: TaskVersion[]
  ) {
    return withLocalScheduler((scheduler) =>
      scheduler.importTasks(data, mode, { expectedTaskVersions })
    )
  }

  cleanupOldExecutions(maxAgeDays: number) {
    return schedulerDb.cleanupOldExecutions(maxAgeDays)
  }

  async cancelExecution(
    executionId: string,
    expectedTaskId?: string,
    expectedRunRevision?: string | null
  ) {
    return withLocalScheduler((scheduler) =>
      scheduler.cancelExecution(executionId, expectedTaskId, expectedRunRevision)
    )
  }

  async resendExecutionNotification(executionId: string, options?: ScheduledResendOptions) {
    return withLocalScheduler((scheduler) =>
      scheduler.resendExecutionNotification(executionId, options)
    )
  }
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

export function isUnknownCommandError(error: unknown): boolean {
  if (error && typeof error === "object" && "code" in error && error.code === "unknown_command")
    return true
  const message = error instanceof Error ? error.message : String(error)
  return /unknown (desktop-write )?command|unsupported command|method not found|RPC command '[^']+' is not exposed to mobile clients/i.test(
    message
  )
}

function rethrowPairedSchedulerError(error: unknown): never {
  if (isUnknownCommandError(error)) {
    throw Object.assign(
      new Error("The paired scheduler does not support this operation", { cause: error }),
      { code: "unsupported-on-remote" }
    )
  }
  throw error
}

function actionReference(taskId: string, target?: Partial<TaskOccurrenceTarget>) {
  return target ? { target: { ...target, taskId } } : { taskId }
}

function runReference(runId: string, taskId?: string, expectedRunRevision?: string | null) {
  if (expectedRunRevision === undefined) return { runId, ...(taskId !== undefined && { taskId }) }
  const schema = expectedRunRevision === null ? taskCancelTargetWire : taskRunTargetWire
  return { target: schema.parse({ runId, taskId, expectedRunRevision }) }
}

const DELETE_COMMAND = "scheduled_task_delete"
let reviewedDeletes:
  | {
      scope: ReturnType<typeof createInteractiveApprovalScope>
      home: ReturnType<typeof schedulerDb.pinned>
      identity: string
      revision: number
    }
  | undefined

async function approvedCall<T>(
  command: string,
  args: Record<string, unknown>,
  beforeDispatch?: () => void
): Promise<T> {
  const home = schedulerDb.pinned()
  const identity = schedulerManagementIdentity()
  const revision = getRuntimeTargetContextRevision()
  const previous = command === DELETE_COMMAND ? reviewedDeletes : undefined
  const reuse =
    previous?.identity === identity && previous.revision === revision && previous.home.isActive()
  const scope = reuse ? previous.scope : createInteractiveApprovalScope([command], { remote: true })
  const pending = new AbortController()
  const offContext = subscribeRuntimeTargetContext(() => pending.abort())
  const offHost = subscribeSchedulerManagement(() => {
    if (identity !== schedulerManagementIdentity()) pending.abort()
  })
  function checkTarget() {
    if (
      pending.signal.aborted ||
      !home.isActive() ||
      getEffectiveSchedulerHostTarget() !== "paired" ||
      identity !== schedulerManagementIdentity()
    )
      throw new InteractiveApprovalRequiredError("approval_target_changed")
  }
  try {
    beforeDispatch?.()
    if (reuse) {
      checkTarget()
      try {
        return await scope.call<T>(command, args)
      } catch (error) {
        if (reviewedDeletes === previous) reviewedDeletes = undefined
        if (
          !(error instanceof InteractiveApprovalRequiredError) ||
          error.code !== "interactive_approval_required"
        )
          throw error
      }
    }
    if (!(await authorizeWithHostPrompt(scope, checkTarget, pending.signal))) {
      throw new SchedulerApprovalCancelledError()
    }
    beforeDispatch?.()
    checkTarget()
    if (command === DELETE_COMMAND) reviewedDeletes = { scope, home, identity, revision }
    return scope.call<T>(command, args)
  } finally {
    offHost()
    offContext()
  }
}

class RemoteSchedulerDataSource implements SchedulerDataSource {
  readonly host = "remote" as const
  private snapshot?: { identity: string; revision: string; rows: TaskExecution[] }
  private pending = new Map<string, Promise<TaskExecution[]>>()
  private currentRead = 0

  async createTask(
    input: CreateScheduledTaskInput,
    beforeDispatch?: () => void,
    authorization?: LocalPersonRun
  ): Promise<ScheduledTask> {
    beforeDispatch?.()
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
    const { expectedCreatedAt, expectedUpdatedAt, expectedDefinitionRevision } = options ?? {}
    const target =
      expectedCreatedAt !== undefined ||
      expectedUpdatedAt !== undefined ||
      expectedDefinitionRevision !== undefined
        ? { expectedCreatedAt, expectedUpdatedAt, expectedDefinitionRevision }
        : undefined
    const task = await transport
      .call<TaskWire | null>("scheduled_task_update", {
        ...actionReference(taskId, target),
        input,
        taskType,
        ...(options?.source === "user" ? { source: "user" } : {}),
        ...(options?.replace ? { replace: true } : {}),
      })
      .catch(rethrowPairedSchedulerError)
    return task ? hydrateTask(task) : null
  }

  deleteTask(
    taskId: string,
    taskType?: string,
    beforeDispatch?: () => void,
    target?: TaskActionTarget,
    interaction: DeleteInteraction = "interactive"
  ): Promise<boolean> {
    const args = { ...actionReference(taskId, target), taskType }
    if (target && interaction === "interactive")
      return approvedCall(DELETE_COMMAND, args, beforeDispatch)
    beforeDispatch?.()
    return transport.call(DELETE_COMMAND, args)
  }

  async getTask(taskId: string): Promise<ScheduledTask | null> {
    const task = await transport.call<TaskWire | null>("scheduled_task_get", { taskId })
    return task ? hydrateTask(task) : null
  }

  pauseTask(taskId: string, taskType?: string, target?: TaskActionTarget): Promise<boolean> {
    return transport.call("scheduled_task_pause", { ...actionReference(taskId, target), taskType })
  }

  resumeTask(
    taskId: string,
    taskType?: string,
    target?: TaskActionTarget,
    authorization?: LocalPersonRun
  ): Promise<boolean> {
    return transport.call("scheduled_task_resume", {
      ...actionReference(taskId, target),
      taskType,
      ...(authorization ? { source: "user" } : {}),
    })
  }

  async runTaskNow(
    taskId: string,
    options?: ScheduledRunRequest,
    beforeDispatch?: () => void
  ): Promise<TaskExecution | null> {
    beforeDispatch?.()
    const execution = await transport.call<ExecutionWire | null>("scheduled_task_run_now", {
      ...actionReference(taskId, options?.target),
      triggerSource: options?.triggerSource,
      taskType: options?.taskType,
      ...(options?.requestId && { requestId: options.requestId }),
    })
    return execution ? hydrateExecution(execution) : null
  }

  private backfillRequest(taskId: string, range: BackfillRange) {
    return { ...range, taskId, start: range.start.toISOString(), end: range.end.toISOString() }
  }

  async previewBackfill(taskId: string, range: BackfillRange): Promise<BackfillSlot[]> {
    const rows = await transport
      .call<Array<{ scheduledFor: string; status: BackfillSlot["status"] }>>(
        "scheduled_task_preview_backfill",
        this.backfillRequest(taskId, range)
      )
      .catch(rethrowPairedSchedulerError)
    return rows.map((row) => ({ ...row, scheduledFor: new Date(row.scheduledFor) }))
  }

  async backfillTask(taskId: string, range: BackfillRange): Promise<TaskExecution[]> {
    const rows = await approvedCall<ExecutionWire[]>(
      "scheduled_task_backfill_batch",
      this.backfillRequest(taskId, range)
    ).catch(rethrowPairedSchedulerError)
    return rows.map(hydrateExecution)
  }

  async skipNextOccurrence(
    taskId: string,
    target?: TaskOccurrenceTarget
  ): Promise<ScheduledTask | null> {
    const task = await transport
      .call<TaskWire | null>("scheduled_task_skip_next", actionReference(taskId, target))
      .catch(rethrowPairedSchedulerError)
    return task ? hydrateTask(task) : null
  }

  async rescheduleNextOccurrence(
    taskId: string,
    runAt: Date,
    target?: TaskOccurrenceTarget
  ): Promise<ScheduledTask | null> {
    const task = await transport
      .call<TaskWire | null>("scheduled_task_reschedule_next", {
        ...actionReference(taskId, target),
        runAt: runAt.toISOString(),
      })
      .catch(rethrowPairedSchedulerError)
    return task ? hydrateTask(task) : null
  }

  async listTasks(filter?: TaskFilter): Promise<ScheduledTask[]> {
    const rows = await transport.call<TaskWire[]>("scheduled_task_list", { filter })
    return rows.map(hydrateTask)
  }

  /** The tasks that failed and wait on the person, as the Host tells them. */
  async listFailedTasks(): Promise<ScheduledTask[]> {
    const rows = await transport.call<TaskWire[]>("scheduled_task_list", {
      filter: { waiting: true },
    })
    return rows.map(hydrateTask)
  }

  async getExecution(executionId: string, options?: RunReadOptions): Promise<TaskExecution | null> {
    const row = await transport
      .call<ExecutionWire | null>("scheduled_task_get_run", { runId: executionId, ...options })
      .catch(rethrowPairedSchedulerError)
    return row ? hydrateExecution(row) : null
  }

  getTaskExecutions(
    taskId: string,
    limit = 50,
    beforeStartedAt?: string,
    taskType?: string,
    beforeId?: string
  ) {
    return this.listRuns({ taskId, taskType, limit, beforeStartedAt, beforeId })
  }

  getStatistics(): Promise<TaskStatistics> {
    return transport.call("scheduled_task_statistics")
  }

  getRecentExecutions(limit = 50) {
    return this.listRuns({ limit })
  }

  getExecutionsSince(since: Date) {
    return this.listRuns({ since })
  }

  getRecentExecutionsMatching(ownsTaskType: (type: string) => boolean, limit: number) {
    return this.listRuns({ ownsTaskType, limit })
  }

  getRunSnapshot(limit: number, since?: number): Promise<TaskExecution[]> {
    const identity = schedulerManagementIdentity()
    const key = JSON.stringify([identity, limit, since])
    const pending = this.pending.get(key)
    if (pending) return pending
    if (this.snapshot?.identity !== identity) this.snapshot = undefined
    const read = this.readRunSnapshot(identity, limit, since, ++this.currentRead).finally(() =>
      this.pending.delete(key)
    )
    this.pending.set(key, read)
    return read
  }

  private async readRunSnapshot(
    identity: string,
    limit: number,
    since: number | undefined,
    request: number
  ) {
    const previous = this.snapshot
    const query = { limit, ...(since !== undefined && { since: new Date(since).toISOString() }) }
    const checkHost = () => {
      if (identity !== schedulerManagementIdentity())
        throw new Error("The paired scheduler changed during refresh")
    }
    let first: RunSnapshotPage<ExecutionWire>
    try {
      first = await transport.call<RunSnapshotPage<ExecutionWire>>("scheduled_task_run_snapshot", {
        ...query,
        ...(previous && { revision: previous.revision }),
      })
    } catch (error) {
      checkHost()
      if (!isUnknownCommandError(error)) throw error
      const counts = { app: 0, plugin: 0 }
      const runs = await this.listRuns({
        stop: (run) => {
          checkHost()
          const kind = unifiedKindForTaskType(run.taskType)
          if (kind !== "connector") counts[kind]++
          return (
            counts.app >= limit &&
            counts.plugin >= limit &&
            (since === undefined || run.startedAt.getTime() < since)
          )
        },
      })
      checkHost()
      return selectRunWindow(runs, limit, since)
    }
    checkHost()
    const { revision, baseRevision, removedIds } = first
    if (baseRevision !== undefined && baseRevision !== previous?.revision)
      throw new Error("Unexpected scheduler history revision")
    const rows = first.rows.map(hydrateExecution)
    let offset = first.nextOffset
    while (offset !== undefined) {
      if (offset !== rows.length || offset <= 0)
        throw new Error("The paired scheduler did not advance the snapshot cursor")
      const page = await transport.call<RunSnapshotPage<ExecutionWire>>(
        "scheduled_task_run_snapshot",
        { ...query, revision, offset }
      )
      checkHost()
      if (page.revision !== revision || page.baseRevision !== baseRevision || !page.rows.length)
        throw new Error("The scheduler history snapshot expired")
      rows.push(...page.rows.map(hydrateExecution))
      offset = page.nextOffset
    }
    const result =
      previous && baseRevision === previous.revision
        ? applyRunDelta(previous.rows, rows, removedIds)
        : rows
    if (request === this.currentRead) this.snapshot = { identity, revision, rows: result }
    return result
  }

  private async listRuns({
    limit,
    since,
    beforeStartedAt,
    beforeId,
    taskId,
    taskType,
    ownsTaskType,
    stop,
  }: {
    stop?: (row: TaskExecution) => boolean
    limit?: number
    since?: Date
    beforeStartedAt?: string
    beforeId?: string
    taskId?: string
    taskType?: string
    ownsTaskType?: (type: string) => boolean
  }): Promise<TaskExecution[]> {
    const result: TaskExecution[] = []
    while (limit === undefined || result.length < limit) {
      const size = limit === undefined || ownsTaskType ? 200 : Math.min(limit - result.length, 200)
      const rows = await transport
        .call<ExecutionWire[]>("scheduled_task_runs", {
          limit: size,
          ...(taskId !== undefined && { taskId, taskType }),
          ...(since && { since: since.toISOString() }),
          ...(beforeStartedAt && { beforeStartedAt }),
          ...(beforeId && { beforeId }),
        })
        .catch(rethrowPairedSchedulerError)
      for (const row of rows) {
        const run = hydrateExecution(row)
        const time = run.startedAt.toISOString()
        if (
          beforeStartedAt &&
          (time > beforeStartedAt ||
            (time === beforeStartedAt && (!beforeId || run.id >= beforeId)))
        ) {
          throw new Error("The paired scheduler did not advance the history cursor")
        }
        if (since && run.startedAt < since) return result
        if (!ownsTaskType || ownsTaskType(run.taskType)) result.push(run)
        if (result.length === limit || stop?.(run)) return result
        beforeStartedAt = time
        beforeId = run.id
      }
      if (rows.length < size) break
    }
    return result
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
    mode: "merge" | "replace" = "merge",
    expectedTaskVersions?: TaskVersion[]
  ): Promise<{ imported: number; skipped: number; errors: string[] }> {
    return approvedCall<{ imported: number; skipped: number; errors: string[] }>(
      expectedTaskVersions ? "scheduled_task_commit_import" : "scheduled_task_import",
      { data, mode, ...(expectedTaskVersions && { expectedTaskVersions }) }
    ).catch(rethrowPairedSchedulerError)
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
  async cancelExecution(
    executionId: string,
    expectedTaskId?: string,
    expectedRunRevision?: string | null
  ): Promise<CancelExecutionOutcome> {
    try {
      return await transport.call<CancelExecutionOutcome>(
        expectedTaskId !== undefined
          ? "scheduled_task_cancel_bound_run"
          : "scheduled_task_cancel_run",
        runReference(executionId, expectedTaskId, expectedRunRevision)
      )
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
    options?: ScheduledResendOptions
  ): Promise<ResendNotificationOutcome> {
    try {
      return await approvedCall<ResendNotificationOutcome>("scheduled_task_resend_notification", {
        ...runReference(executionId, options?.expectedTaskId, options?.expectedRunRevision),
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

export const localDataSource: SchedulerDataSource = new LocalSchedulerDataSource()
/** The paired host's schedule, whichever one the scheduler page is set to show. */
export const pairedSchedulerDataSource = new RemoteSchedulerDataSource()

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
