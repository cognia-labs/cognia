import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  TaskExecutionTriggerSource,
  TaskFilter,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import { LOCAL_PERSON_RUN, type LocalPersonRun } from "@/lib/execution/acting-authority"
import { isContactWindow, isLeaseStamp } from "./contact-lease"
import { schedulerDb, type TaskRunCounts } from "./scheduler-db"
import { getTaskScheduler } from "./task-scheduler"

const COMMANDS = new Set([
  "scheduled_task_list",
  "scheduled_task_get",
  "scheduled_task_runs",
  "scheduled_task_create",
  "scheduled_task_update",
  "scheduled_task_delete",
  "scheduled_task_pause",
  "scheduled_task_resume",
  "scheduled_task_contact_lease",
  "scheduled_task_run_now",
  "scheduled_task_cancel_run",
  "scheduled_task_backfill",
  "scheduled_task_statistics",
  "scheduled_task_upcoming",
  "scheduled_task_export",
  "scheduled_task_import",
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
  if (!value || typeof value !== "object") throw new Error("input is required")
  const input = value as CreateScheduledTaskInput
  return {
    ...input,
    trigger: {
      ...input.trigger,
      ...("runAt" in input.trigger && input.trigger.runAt
        ? { runAt: new Date(input.trigger.runAt) }
        : {}),
    },
    endAt: input.endAt ? new Date(input.endAt) : undefined,
  }
}

function reviveUpdateInput(value: unknown): UpdateScheduledTaskInput {
  if (!value || typeof value !== "object") throw new Error("input is required")
  const input = value as UpdateScheduledTaskInput
  return {
    ...input,
    trigger: input.trigger
      ? {
          ...input.trigger,
          ...("runAt" in input.trigger && input.trigger.runAt
            ? { runAt: new Date(input.trigger.runAt) }
            : {}),
        }
      : undefined,
    endAt: input.endAt ? new Date(input.endAt) : input.endAt,
  }
}

function reviveImportedTask(task: ScheduledTask): ScheduledTask {
  return {
    ...task,
    trigger: {
      ...task.trigger,
      ...("runAt" in task.trigger && task.trigger.runAt
        ? { runAt: new Date(task.trigger.runAt) }
        : {}),
    },
    endAt: task.endAt ? new Date(task.endAt) : undefined,
    lastRunAt: task.lastRunAt ? new Date(task.lastRunAt) : undefined,
    nextRunAt: task.nextRunAt ? new Date(task.nextRunAt) : undefined,
    lastTerminalAt: task.lastTerminalAt ? new Date(task.lastTerminalAt) : undefined,
    createdAt: new Date(task.createdAt),
    updatedAt: new Date(task.updatedAt),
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
      const filter = payload.filter as TaskFilter | undefined
      return filter && Object.keys(filter).length > 0
        ? schedulerDb.getFilteredTasks(filter)
        : schedulerDb.getAllTasks()
    }
    case "scheduled_task_get":
      return scheduler.getTask(stringField(payload, "taskId"))
    case "scheduled_task_runs": {
      const limit =
        typeof payload.limit === "number" ? Math.min(Math.max(payload.limit, 1), 200) : 50
      if (typeof payload.taskId === "string") {
        return schedulerDb.getTaskExecutions(
          payload.taskId,
          limit,
          typeof payload.beforeStartedAt === "string" ? payload.beforeStartedAt : undefined
        )
      }
      return schedulerDb.getRecentExecutions(limit)
    }
    case "scheduled_task_create":
      return scheduler.createTask(reviveCreateInput(payload.input), {
        localAuthorization: pairedAuthorization(payload),
      })
    case "scheduled_task_update":
      // A paired device says `source: "user"` for an edit made in its UI; any
      // other value, or none, is not a person's edit.
      return scheduler.updateTask(
        stringField(payload, "taskId"),
        reviveUpdateInput(payload.input),
        {
          ...(payload.source === "user" ? { source: "user" as const } : {}),
          localAuthorization: pairedAuthorization(payload),
        }
      )
    case "scheduled_task_delete":
      // A successful remote delete lets the caller resume its local copy.
      // Require the drain even for clients that omit the confirmation flag.
      return scheduler.deleteTask(stringField(payload, "taskId"), {
        confirmStop: true,
        ...(payload.expectedRunStats !== undefined
          ? { expectedRunStats: expectedRunCounts(payload.expectedRunStats) }
          : {}),
      })
    case "scheduled_task_pause":
      return scheduler.pauseTask(stringField(payload, "taskId"))
    case "scheduled_task_resume":
      return scheduler.resumeTask(stringField(payload, "taskId"), {
        localAuthorization: pairedAuthorization(payload),
      })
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
    case "scheduled_task_run_now":
      return scheduler.runTaskNow(stringField(payload, "taskId"), {
        triggerSource:
          typeof payload.triggerSource === "string"
            ? (payload.triggerSource as TaskExecutionTriggerSource)
            : "run-now",
      })
    case "scheduled_task_cancel_run":
      // Answers the same outcome shape the local source does, so a caller does
      // not have to tell "the run was already finished" from "this host has no
      // such command" by inspecting an error string.
      return scheduler.cancelExecution(stringField(payload, "runId"))
    case "scheduled_task_backfill":
      return scheduler.backfillTask(stringField(payload, "taskId"), {
        start: dateField(payload, "start"),
        end: dateField(payload, "end"),
      })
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
    case "scheduled_task_import": {
      if (!payload.data || typeof payload.data !== "object") throw new Error("data is required")
      const data = payload.data as { version: number; tasks: ScheduledTask[] }
      return scheduler.importTasks(
        { ...data, tasks: data.tasks.map(reviveImportedTask) },
        payload.mode === "replace" ? "replace" : "merge",
        { provenance: importProvenance(payload.provenance) }
      )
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
