import type { ScheduledTaskStatus, ScheduledTaskType, TaskFilter } from "@/types/scheduler"
import { registerNodeExecutor } from "../registry"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { backfillErrorKey } from "@/lib/scheduler/errors"
import { assertTaskWriteAllowed } from "@/lib/scheduler/write-authority"
import { captureDatabaseScope } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import {
  reviewedTaskVersion,
  taskActionTarget,
  taskOccurrenceTarget,
} from "@/lib/scheduler/task-revision"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { parseInvokeError } from "@/lib/tauri/command-error"
import { taskSubject, whileActingOn } from "@/lib/workflow/runtime/event-cause"
import {
  buildSchedulerCreateInput,
  buildSchedulerUpdateInput,
  clampSchedulerExecutionLimit,
  clampSchedulerTaskLimit,
  nonRetryable,
  normalizeOptionalString,
  normalizeSchedulerDate,
  normalizeSchedulerStatuses,
  normalizeSchedulerTypes,
  normalizeSchedulerTaskType,
  normalizeStringList,
  parseSchedulerImportData,
  parseSchedulerObjectParam,
  readRequiredSchedulerString,
  requireSchedulerExecutionId,
  requireSchedulerTaskId,
  toWorkflowScheduledTask,
  toWorkflowTaskExecution,
} from "../shared/executor-support"

// A workflow is unattended even if its original trigger was a button.
// No node may grant itself confirmation or choose its creator.
function bindScheduler(signal: AbortSignal) {
  const home = captureDatabaseScope()
  return () => {
    signal.throwIfAborted()
    if (!home.isActive()) throw nonRetryable("The scheduler account changed")
    return getTaskScheduler()
  }
}

async function authorizeMutation(id: string, signal: AbortSignal) {
  const scheduler = bindScheduler(signal)
  const task = await scheduler().getTask(id)
  if (!task) throw nonRetryable(`Scheduled task not found: ${id}`)
  await assertTaskWriteAllowed({ source: "agent", taskType: task.type, operation: "mutate" })
  return { scheduler, reviewed: task }
}

function workflowCreator(runId: string) {
  return { kind: "agent" as const, sessionId: `workflow:${runId}` }
}

// ── action.scheduler.task.* ───────────────────────────────────────────────
registerNodeExecutor({
  kind: "action.scheduler.task.create",
  typeVersion: 1,
  execute: async (ctx) => {
    const scheduler = bindScheduler(ctx.signal)
    const input = buildSchedulerCreateInput(ctx.params)
    await assertTaskWriteAllowed({ source: "agent", taskType: input.type })
    const task = await scheduler().createTask(
      { ...input, createdBy: workflowCreator(ctx.runId) },
      { quota: "agent" }
    )
    return { output: { taskId: task.id, task: toWorkflowScheduledTask(task) } }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.get",
  typeVersion: 1,
  execute: async (ctx) => {
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.get")
    const task = await getTaskScheduler().getTask(taskId)
    return { output: { taskId, task: toWorkflowScheduledTask(task) } }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.list",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      statuses?: ScheduledTaskStatus[]
      statusesRaw?: string
      types?: ScheduledTaskType[]
      typesRaw?: string
      tags?: string[]
      tagsRaw?: string
      search?: string
      limit?: number
    }
    const limit = clampSchedulerTaskLimit(params.limit)
    const filter: TaskFilter = {
      statuses: normalizeSchedulerStatuses(params.statuses, params.statusesRaw),
      types: normalizeSchedulerTypes(params.types, params.typesRaw),
      tags: normalizeStringList(params.tags, params.tagsRaw),
      search: normalizeOptionalString(params.search),
    }
    const hasFilter = Boolean(
      filter.statuses?.length || filter.types?.length || filter.tags?.length || filter.search
    )
    const tasks = hasFilter
      ? await schedulerDb.getFilteredTasks(filter)
      : await schedulerDb.getAllTasks()
    const safeTasks = tasks.slice(0, limit)
    return {
      output: {
        count: safeTasks.length,
        tasks: safeTasks.map(toWorkflowScheduledTask),
        task: toWorkflowScheduledTask(safeTasks[0]),
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.update",
  typeVersion: 1,
  execute: async (ctx) => {
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.update")
    const patch = buildSchedulerUpdateInput(ctx.params)
    if (Object.keys(patch).length === 0) {
      throw nonRetryable("action.scheduler.task.update requires at least one patch field")
    }
    const { scheduler, reviewed } = await authorizeMutation(taskId, ctx.signal)
    const task = await scheduler().updateTask(taskId, patch, {
      ...taskActionTarget(reviewed),
      source: "agent",
    })
    return { output: { taskId, changed: task !== null, task: toWorkflowScheduledTask(task) } }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.pause",
  typeVersion: 1,
  execute: async (ctx) => {
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.pause")
    const { scheduler, reviewed } = await authorizeMutation(taskId, ctx.signal)
    const changed = await scheduler().pauseTask(taskId, taskActionTarget(reviewed))
    return { output: { taskId, changed } }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.resume",
  typeVersion: 1,
  execute: async (ctx) => {
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.resume")
    const { scheduler, reviewed } = await authorizeMutation(taskId, ctx.signal)
    const changed = await scheduler().resumeTask(taskId, taskActionTarget(reviewed))
    return { output: { taskId, changed } }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.delete",
  typeVersion: 1,
  execute: async (ctx) => {
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.delete")
    const { scheduler, reviewed } = await authorizeMutation(taskId, ctx.signal)
    const deleted = await scheduler().deleteTask(taskId, taskActionTarget(reviewed))
    return { output: { taskId, deleted } }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.runNow",
  typeVersion: 1,
  execute: async (ctx) => {
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.runNow")
    const { scheduler, reviewed } = await authorizeMutation(taskId, ctx.signal)
    // The task settling is this workflow's doing: `trigger.scheduler.taskCompleted`
    // must not start it again.
    const execution = await whileActingOn(taskSubject(taskId), ctx.workflowId, () =>
      scheduler().runTaskNow(taskId, {
        triggerSource: "run-now",
        ...taskOccurrenceTarget(reviewed),
      })
    )
    return {
      output: {
        taskId,
        ran: execution !== null,
        executionId: execution?.id ?? null,
        execution: toWorkflowTaskExecution(execution),
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.executions",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { limit?: number }
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.executions")
    const executions = await getTaskScheduler().getTaskExecutions(
      taskId,
      clampSchedulerExecutionLimit(params.limit)
    )
    const safeExecutions = executions.map(toWorkflowTaskExecution)
    return {
      output: {
        taskId,
        count: safeExecutions.length,
        executions: safeExecutions,
        execution: safeExecutions[0] ?? null,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.backfill",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { start?: string; end?: string }
    const taskId = requireSchedulerTaskId(ctx, "action.scheduler.task.backfill")
    const start = normalizeSchedulerDate(params.start, "scheduler backfill start")
    const end = normalizeSchedulerDate(params.end, "scheduler backfill end")
    if (!start) throw nonRetryable("action.scheduler.task.backfill requires 'start'")
    if (!end) throw nonRetryable("action.scheduler.task.backfill requires 'end'")
    const { scheduler, reviewed } = await authorizeMutation(taskId, ctx.signal)
    const executions = await whileActingOn(taskSubject(taskId), ctx.workflowId, () =>
      scheduler().backfillTask(taskId, { start, end, expectedTask: reviewedTaskVersion(reviewed) })
    ).catch(async (error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") throw error
      const parsed = parseInvokeError(error)
      const key = backfillErrorKey(parsed.message)
      if (!key || parsed.retryable) throw error
      const t = await getRuntimeTranslator("scheduler")
      throw nonRetryable(t("backfill.error", { message: t(key) }))
    })
    const { summarizeBackfillExecutions } = await import("@/lib/scheduler/backfill")
    const summary = summarizeBackfillExecutions(executions)
    const safeExecutions = executions.map(toWorkflowTaskExecution)
    return {
      output: {
        taskId,
        count: safeExecutions.length,
        completed: summary.completed,
        failed: summary.failed,
        skipped: summary.skipped,
        pending: summary.pending,
        running: summary.running,
        cancelled: summary.cancelled,
        executions: safeExecutions,
        execution: safeExecutions[0] ?? null,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.export",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { taskIds?: string[]; taskIdsRaw?: string }
    const taskIds = normalizeStringList(params.taskIds, params.taskIdsRaw)
    const data = await getTaskScheduler().exportTasks(taskIds)
    const tasks = data.tasks.map(toWorkflowScheduledTask)
    return {
      output: {
        version: data.version,
        exportedAt: data.exportedAt,
        count: tasks.length,
        data,
        tasks,
        task: tasks[0] ?? null,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.task.import",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      data?: unknown
      dataJson?: string
      mode?: "merge" | "replace"
    }
    const data = parseSchedulerImportData(params.data, params.dataJson)
    const mode = params.mode === "replace" ? "replace" : "merge"
    if (!Array.isArray(data.tasks) || !data.version) throw nonRetryable("Invalid scheduler import")
    // Preflight the whole batch before replace can delete any existing schedules.
    const scheduler = bindScheduler(ctx.signal)
    const existing = await schedulerDb.getAllTasks()
    if (mode === "replace") {
      for (const task of existing)
        await assertTaskWriteAllowed({ source: "agent", taskType: task.type, operation: "mutate" })
    }
    const ids = new Set(mode === "merge" ? existing.map((task) => task.id) : [])
    let count =
      mode === "merge" ? existing.filter((task) => task.createdBy?.kind === "agent").length : 0
    for (const task of data.tasks) {
      const taskType = normalizeSchedulerTaskType(task?.type)
      if (!task.id || !task.name || !task.trigger) throw nonRetryable("Invalid scheduled task")
      if (ids.has(task.id)) continue
      await assertTaskWriteAllowed(
        { source: "agent", taskType },
        { countTasksBySource: async () => count }
      )
      ids.add(task.id)
      count++
    }
    const tasks = data.tasks.map((task) => ({ ...task, createdBy: workflowCreator(ctx.runId) }))
    const result = await scheduler().importTasks({ ...data, tasks }, mode, {
      expectedTaskVersions: existing.map(reviewedTaskVersion),
    })
    return { output: result }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.status",
  typeVersion: 1,
  execute: async () => ({ output: getTaskScheduler().getStatus() }),
})

registerNodeExecutor({
  kind: "action.scheduler.statistics",
  typeVersion: 1,
  execute: async () => ({ output: await schedulerDb.getStatistics() }),
})

registerNodeExecutor({
  kind: "action.scheduler.upcoming",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { limit?: number }
    const tasks = await schedulerDb.getUpcomingTasks(clampSchedulerTaskLimit(params.limit))
    const safeTasks = tasks.map(toWorkflowScheduledTask)
    return {
      output: {
        count: safeTasks.length,
        tasks: safeTasks,
        task: safeTasks[0] ?? null,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.executions.recent",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { limit?: number }
    const executions = await schedulerDb.getRecentExecutions(
      clampSchedulerExecutionLimit(params.limit)
    )
    const safeExecutions = executions.map(toWorkflowTaskExecution)
    return {
      output: {
        count: safeExecutions.length,
        executions: safeExecutions,
        execution: safeExecutions[0] ?? null,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.execution.get",
  typeVersion: 1,
  execute: async (ctx) => {
    const executionId = requireSchedulerExecutionId(ctx, "action.scheduler.execution.get")
    const execution = await schedulerDb.getExecution(executionId)
    return {
      output: {
        executionId,
        execution: toWorkflowTaskExecution(execution),
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.scheduler.event.trigger",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      eventType?: string
      eventSource?: string
      payload?: Record<string, unknown>
      payloadJson?: string
    }
    const eventType = readRequiredSchedulerString(
      params.eventType,
      "scheduler event trigger eventType"
    )
    const eventSource = normalizeOptionalString(params.eventSource)
    const payload = parseSchedulerObjectParam(
      params.payload,
      params.payloadJson,
      "scheduler event payloadJson"
    )
    ctx.signal.throwIfAborted()
    await getTaskScheduler().triggerEventTask(eventType, eventSource, payload)
    return {
      output: {
        eventType,
        eventSource,
        triggered: true,
        payload: payload ?? {},
      },
    }
  },
})
