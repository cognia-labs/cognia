import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  TaskExecutionTriggerSource,
  TaskFilter,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import { LOCAL_PERSON_RUN, type LocalPersonRun } from "@/lib/execution/acting-authority"
import type { BackfillRange } from "./backfill"
import { isContactWindow, isLeaseStamp } from "./contact-lease"
import { listFailedTasks } from "@/lib/db/obligations"
import { schedulerDb, type TaskRunCounts } from "./scheduler-db"
import { getTaskScheduler } from "./task-scheduler"
import { requestRunReceipt } from "./run-snapshot"
import {
  createScheduledTaskInput,
  updateScheduledTaskInput,
  taskVersion,
  taskActionTargetWire,
  taskOccurrenceTargetWire,
  taskRunTargetWire,
  taskCancelTargetWire,
  manualRunTargetWire,
  taskTimingTargetWire,
} from "./task-wire"
import { hydrateTrigger, parseTaskImport } from "./task-import"

const COMMANDS = new Set([
  "scheduled_task_list",
  "scheduled_task_get",
  "scheduled_task_runs",
  "scheduled_task_run_snapshot",
  "scheduled_task_get_run",
  "scheduled_task_skip_next",
  "scheduled_task_reschedule_next",
  "scheduled_task_resend_notification",
  "scheduled_task_create",
  "scheduled_task_update",
  "scheduled_task_delete",
  "scheduled_task_pause",
  "scheduled_task_resume",
  "scheduled_task_contact_lease",
  "scheduled_task_run_now",
  "scheduled_task_cancel_run",
  "scheduled_task_cancel_bound_run",
  "scheduled_task_backfill",
  "scheduled_task_statistics",
  "scheduled_task_upcoming",
  "scheduled_task_export",
  "scheduled_task_commit_import",
  "scheduled_task_import",
  "scheduled_task_preview_backfill",
  "scheduled_task_backfill_batch",
  "scheduled_task_cleanup",
  "scheduled_task_emit_event",
])

export function isScheduledTaskRpc(command: string): boolean {
  return COMMANDS.has(command)
}

function stringField(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${key} is required`)
  }
  return value
}

function actionReference<T extends { taskId: string }>(
  payload: Record<string, unknown>,
  schema: { parse(value: unknown): T }
) {
  if (payload.target === undefined)
    return { taskId: stringField(payload, "taskId"), condition: undefined }
  if (payload.taskId !== undefined) throw new Error("Specify either taskId or target")
  const { taskId, ...condition } = schema.parse(payload.target)
  return { taskId, condition }
}

function runReference<
  T extends { taskId: string; runId: string; expectedRunRevision: string | null },
>(payload: Record<string, unknown>, command: string, schema: { parse(value: unknown): T }) {
  if (payload.expectedRunRevision !== undefined)
    throw new Error("expectedRunRevision must be supplied in target")
  if (payload.target !== undefined) {
    if (
      command === "scheduled_task_cancel_run" ||
      payload.runId !== undefined ||
      payload.taskId !== undefined
    )
      throw new Error("Specify either run IDs or a bound target")
    return schema.parse(payload.target)
  }
  return {
    runId: stringField(payload, "runId"),
    taskId:
      command === "scheduled_task_cancel_bound_run" || payload.taskId !== undefined
        ? stringField(payload, "taskId")
        : undefined,
    expectedRunRevision: undefined,
  }
}

function expectedRunCounts(value: unknown): TaskRunCounts {
  const stats = value as Partial<TaskRunCounts> | null
  const count = (key: keyof TaskRunCounts) => {
    const n = stats?.[key]
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
      throw new Error(`invalid_task_ledger: expected a non-negative integer for ${key}`)
    }
    return n
  }
  return {
    runCount: count("runCount"),
    successCount: count("successCount"),
    failureCount: count("failureCount"),
  }
}

function dateField(payload: Record<string, unknown>, key: string): Date {
  const value = stringField(payload, key)
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw new Error(`${key} must be an ISO date`)
  return parsed
}

function reviveCreateInput(value: unknown): CreateScheduledTaskInput {
  const input = createScheduledTaskInput.parse(value)
  return {
    ...input,
    trigger: hydrateTrigger(input.trigger) as CreateScheduledTaskInput["trigger"],
    endAt: input.endAt ? new Date(input.endAt) : undefined,
  }
}

function reviveUpdateInput(value: unknown): UpdateScheduledTaskInput {
  const input = updateScheduledTaskInput.parse(value)
  return {
    ...input,
    clearFields: input.clearFields as UpdateScheduledTaskInput["clearFields"],
    trigger: input.trigger ? hydrateTrigger(input.trigger) : undefined,
    endAt: typeof input.endAt === "string" ? new Date(input.endAt) : input.endAt,
  }
}

/**
 * Who sent an import, as the sender describes it (ADR-0224). A migration
 * names its operation so the host's row can be found when it is replayed;
 * anything malformed is dropped, leaving a plain import.
 */
function importProvenance(
  value: unknown
): Omit<NonNullable<ScheduledTask["provenance"]>, "at"> | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const kind = record.kind === "migration" ? "migration" : "import"
  return {
    kind,
    ...(typeof record.sourceLabel === "string" && record.sourceLabel.length > 0
      ? { sourceLabel: record.sourceLabel.slice(0, 200) }
      : {}),
    ...(typeof record.operationId === "string" && record.operationId.length > 0
      ? { operationId: record.operationId }
      : {}),
  }
}

/**
 * The local person's own write from a paired device. The device says it was a
 * person in its interface; `pairedReader` is the Host's stamp, which replaces
 * whatever the device sent, that the device belongs to this Host's owner.
 */
function pairedAuthorization(payload: Record<string, unknown>): LocalPersonRun | undefined {
  return payload.source === "user" && payload.pairedReader === "owner"
    ? LOCAL_PERSON_RUN
    : undefined
}

export async function dispatchScheduledTaskRpc(
  command: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  const scheduler = getTaskScheduler()
  switch (command) {
    case "scheduled_task_list": {
      const { waiting, ...filter } = (payload.filter ?? {}) as TaskFilter & { waiting?: boolean }
      const tasks = await (Object.keys(filter).length > 0
        ? schedulerDb.getFilteredTasks(filter)
        : schedulerDb.getAllTasks())
      if (!waiting) return tasks
      const failed = new Set((await listFailedTasks()).map((task) => task.id))
      return tasks.filter((task) => failed.has(task.id))
    }
    case "scheduled_task_get":
      return scheduler.getTask(stringField(payload, "taskId"))
    case "scheduled_task_get_run": {
      const home = schedulerDb.pinned()
      const run = await home.getExecution(stringField(payload, "runId"), {
        includePendingStarts: true,
        ...(payload.receiptOnly === true && { receiptOnly: true }),
      })
      if (!run || !home.isActive()) return null
      const [settled] = await home.resolveExecutionDeliveries([run])
      return home.isActive() ? settled : null
    }
    case "scheduled_task_skip_next":
    case "scheduled_task_reschedule_next": {
      const { taskId, condition } = actionReference(payload, taskOccurrenceTargetWire)
      return command === "scheduled_task_skip_next"
        ? scheduler.skipNextOccurrence(taskId, condition)
        : scheduler.rescheduleNextOccurrence(taskId, dateField(payload, "runAt"), condition)
    }
    case "scheduled_task_resend_notification": {
      const { runId, taskId, expectedRunRevision } = runReference(
        payload,
        command,
        taskRunTargetWire
      )
      return scheduler.resendExecutionNotification(runId, {
        ...(taskId !== undefined && { expectedTaskId: taskId }),
        ...(expectedRunRevision !== undefined && { expectedRunRevision }),
        failedOnly: payload.failedOnly !== false,
      })
    }
    case "scheduled_task_run_snapshot": {
      const home = schedulerDb.pinned()
      const { limit, offset, revision } = payload
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
        throw new Error("Invalid scheduler history limit")
      if (revision !== undefined && (typeof revision !== "string" || !revision))
        throw new Error("Invalid scheduler history revision")
      if (
        offset !== undefined &&
        (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1 || !revision)
      )
        throw new Error("Invalid scheduler history offset")
      const since = payload.since === undefined ? undefined : dateField(payload, "since").getTime()
      const page = await home.runSnapshotPage(limit, since, revision, offset)
      if (!home.isActive()) throw new Error("The scheduler account changed")
      return page
    }
    case "scheduled_task_runs": {
      const before =
        payload.beforeStartedAt === undefined
          ? undefined
          : dateField(payload, "beforeStartedAt").toISOString()
      const beforeId = payload.beforeId === undefined ? undefined : stringField(payload, "beforeId")
      const since =
        payload.since === undefined ? undefined : dateField(payload, "since").toISOString()
      const limit =
        typeof payload.limit === "number" ? Math.min(Math.max(payload.limit, 1), 200) : 50
      const home = schedulerDb.pinned()
      const rows =
        typeof payload.taskId === "string"
          ? await home.getTaskExecutions(payload.taskId, limit, before, beforeId)
          : await home.getRecentExecutions(limit, before, beforeId, since)
      if (!home.isActive()) return []
      const settled = await home.resolveExecutionDeliveries(rows)
      return home.isActive() ? settled : []
    }
    case "scheduled_task_create": {
      const input = reviveCreateInput(payload.input)
      return scheduler.createTask(input, {
        localAuthorization: pairedAuthorization(payload),
        quota: input.createdBy?.kind,
      })
    }
    case "scheduled_task_update": {
      const { taskId, condition } = actionReference(payload, taskActionTargetWire)
      // A paired device says `source: "user"` for an edit made in its UI; any
      // other value, or none, is not a person's edit.
      return scheduler.updateTask(taskId, reviveUpdateInput(payload.input), {
        ...condition,
        ...(payload.source === "user" ? { source: "user" as const } : {}),
        localAuthorization: pairedAuthorization(payload),
        ...(payload.replace === true && { replace: true }),
      })
    }
    case "scheduled_task_delete": {
      const { taskId, condition } = actionReference(payload, taskTimingTargetWire)
      // A successful remote delete lets the caller resume its local copy.
      // Require the drain even for clients that omit the confirmation flag.
      return scheduler.deleteTask(taskId, {
        confirmStop: true,
        ...condition,
        ...(payload.expectedRunStats !== undefined
          ? { expectedRunStats: expectedRunCounts(payload.expectedRunStats) }
          : {}),
      })
    }
    case "scheduled_task_pause":
    case "scheduled_task_resume": {
      const { taskId, condition } = actionReference(payload, taskActionTargetWire)
      return command === "scheduled_task_pause"
        ? scheduler.pauseTask(taskId, condition)
        : scheduler.resumeTask(taskId, condition, {
            localAuthorization: pairedAuthorization(payload),
          })
    }
    case "scheduled_task_contact_lease": {
      const { windowMs, sentAt } = payload
      if (windowMs !== null && !isContactWindow(windowMs)) {
        throw new Error("windowMs must be null or a supported contact window")
      }
      if (sentAt !== undefined && !isLeaseStamp(sentAt)) {
        throw new Error("sentAt must be epoch milliseconds")
      }
      return scheduler.setContactLease(
        stringField(payload, "taskId"),
        stringField(payload, "operationId"),
        windowMs,
        sentAt
      )
    }
    case "scheduled_task_run_now": {
      const { taskId, condition } = actionReference(payload, manualRunTargetWire)
      const triggerSource =
        typeof payload.triggerSource === "string"
          ? (payload.triggerSource as TaskExecutionTriggerSource)
          : "run-now"
      const options = { triggerSource, ...condition }
      if (payload.requestId === undefined) return scheduler.runTaskNow(taskId, options)
      const requestId = stringField(payload, "requestId")
      return requestRunReceipt((onAccepted) =>
        scheduler.runTaskNow(taskId, { requestId, ...options, onAccepted })
      )
    }
    case "scheduled_task_cancel_bound_run":
    case "scheduled_task_cancel_run": {
      const { runId, taskId, expectedRunRevision } = runReference(
        payload,
        command,
        taskCancelTargetWire
      )
      if (expectedRunRevision !== undefined)
        return scheduler.cancelExecution(runId, taskId, expectedRunRevision)
      return taskId !== undefined
        ? scheduler.cancelExecution(runId, taskId)
        : scheduler.cancelExecution(runId)
    }
    case "scheduled_task_preview_backfill":
    case "scheduled_task_backfill_batch":
    case "scheduled_task_backfill": {
      const taskId = stringField(payload, "taskId")
      const { reprocess, concurrency } = payload
      if (
        reprocess !== undefined &&
        reprocess !== "missing" &&
        reprocess !== "failed" &&
        reprocess !== "all"
      )
        throw new Error("Invalid backfill mode")
      if (
        concurrency !== undefined &&
        (typeof concurrency !== "number" || !Number.isSafeInteger(concurrency) || concurrency < 1)
      )
        throw new Error("Invalid backfill concurrency")
      const range: BackfillRange = {
        start: dateField(payload, "start"),
        end: dateField(payload, "end"),
        reprocess,
        concurrency,
        ...(payload.expectedTask !== undefined && {
          expectedTask: taskVersion.parse(payload.expectedTask),
        }),
      }
      return command === "scheduled_task_preview_backfill"
        ? scheduler.previewBackfill(taskId, range)
        : scheduler.backfillTask(taskId, range)
    }
    case "scheduled_task_statistics":
      return schedulerDb.getStatistics()
    case "scheduled_task_upcoming":
      return schedulerDb.getUpcomingTasks(
        typeof payload.limit === "number" ? Math.min(Math.max(payload.limit, 1), 100) : 10
      )
    case "scheduled_task_export":
      return scheduler.exportTasks(
        Array.isArray(payload.taskIds)
          ? payload.taskIds.filter((id): id is string => typeof id === "string")
          : undefined
      )
    case "scheduled_task_commit_import":
    case "scheduled_task_import": {
      if (
        command === "scheduled_task_commit_import" &&
        !Array.isArray(payload.expectedTaskVersions)
      )
        throw new Error("Task versions required")
      if (!payload.data || typeof payload.data !== "object") throw new Error("data is required")
      const data = parseTaskImport(payload.data)
      return scheduler.importTasks(data, payload.mode === "replace" ? "replace" : "merge", {
        provenance: importProvenance(payload.provenance),
        ...(payload.expectedTaskVersions !== undefined
          ? { expectedTaskVersions: taskVersion.array().parse(payload.expectedTaskVersions) }
          : {}),
      })
    }
    case "scheduled_task_cleanup":
      return schedulerDb.cleanupOldExecutions(
        typeof payload.maxAgeDays === "number" ? Math.max(payload.maxAgeDays, 1) : 30
      )
    case "scheduled_task_emit_event":
      return scheduler.triggerEventTask(
        stringField(payload, "eventType"),
        typeof payload.eventSource === "string" ? payload.eventSource : undefined,
        payload.data && typeof payload.data === "object"
          ? (payload.data as Record<string, unknown>)
          : undefined
      )
    default:
      throw new Error(`unsupported scheduled task command: ${command}`)
  }
}
