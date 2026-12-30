import { maxTime } from "date-fns/constants"
import { overrideThroughMs } from "./occurrence"
import type { ScheduledTask, TaskTrigger } from "@/types/scheduler"
import { assertRunsHere, isOwnedElsewhere } from "@/lib/placement/ownership"
import { getNextCronTime } from "./cron-parser"
import { advancePastExcludedDates, isPastEndAt, isAtMaxRuns } from "./runtime-policy"
import { isRetiredMaintenanceTask } from "./maintenance-tasks"
import { isDeprecatedTaskType } from "./host-support"
import { SchedulerError } from "./errors"

export {
  matchesTaskPrecondition,
  sameTaskDefinition,
  sameTaskRevision,
  taskPrecondition,
  type TaskPrecondition,
} from "./task-revision"

export function scheduleHasEnded(task: ScheduledTask, now: Date): boolean {
  return (
    isPastEndAt(task, now) ||
    (task.trigger.type === "interval" &&
      !task.nextRunAt &&
      !calculateNextRunTime(task, { fromDate: now }))
  )
}

export function pausePlan(task: ScheduledTask): Partial<ScheduledTask> | null {
  if (task.status === "expired" || isOwnedElsewhere(task.owner) || isRetiredMaintenanceTask(task))
    return null
  return { status: "paused" }
}

export function resumePlan(task: ScheduledTask, now: Date): Partial<ScheduledTask> | null {
  assertRunsHere("scheduled-task", task.owner)
  if (task.status !== "paused" || isRetiredMaintenanceTask(task)) return null
  if (isDeprecatedTaskType(task.type)) throw SchedulerError.deprecatedTaskType(task.type)
  if (isAtMaxRuns(task) || scheduleHasEnded(task, now)) {
    return {
      status: "expired",
      lastTerminalReason: isAtMaxRuns(task) ? "max-runs-reached" : "ended",
      lastTerminalAt: now,
      nextRunAt: undefined,
    }
  }
  if (task.trigger.type === "once" && (!task.trigger.runAt || task.trigger.runAt <= now)) {
    return {
      status: "expired",
      lastTerminalReason: "once-expired",
      lastTerminalAt: now,
      nextRunAt: undefined,
    }
  }
  return {
    status: "active",
    ...(task.lastTerminalReason === "auto-paused"
      ? { consecutiveFailures: 0, lastTerminalReason: undefined, lastTerminalAt: undefined }
      : {}),
    ...activationTiming(task, now, task.nextRunAt),
  }
}

export function activationTiming(task: ScheduledTask, now: Date, cursor?: Date) {
  const { trigger } = task
  const override = trigger.nextRunOverride
  if (override && override.runAt > now) return { nextRunAt: override.runAt }
  const recurring = trigger.type === "interval" || trigger.type === "cron"
  const nextRunAt = override
    ? nextAfterOverride(task, override, now)
    : recurring && cursor && cursor > now
      ? skipExcludedDates(trigger, cursor)
      : calculateNextRunTime(task, { fromDate: now })
  return {
    ...(override && { trigger: { ...trigger, nextRunOverride: undefined } }),
    nextRunAt,
    ...(trigger.type === "interval" &&
      !nextRunAt && {
        status: "expired" as const,
        lastTerminalReason: "ended" as const,
        lastTerminalAt: now,
      }),
  }
}

export function nextAfterOverride(
  task: ScheduledTask,
  override: NonNullable<TaskTrigger["nextRunOverride"]>,
  through: Date
): Date | undefined {
  const end = overrideThroughMs(override.runAt.getTime(), override.replacesSlot?.getTime())
  return calculateNextRunTime(task, {
    fromDate: new Date(Math.max(through.getTime(), end)),
    intervalBase: override.replacesSlot,
  })
}

export function regularSlot(task: Pick<ScheduledTask, "trigger" | "nextRunAt">) {
  const override = task.trigger.nextRunOverride
  return override ? override.replacesSlot : task.nextRunAt
}

export function intervalAnchor(
  task: Pick<ScheduledTask, "trigger" | "createdAt" | "intervalAnchorMs" | "nextRunAt">
): Date {
  if (task.intervalAnchorMs !== undefined) return new Date(task.intervalAnchorMs)
  const { intervalMs } = task.trigger
  const cursor = regularSlot(task)
  if (!intervalMs || !cursor || !task.createdAt) return task.createdAt
  const steps = Math.ceil((cursor.getTime() - task.createdAt.getTime()) / intervalMs)
  return new Date(cursor.getTime() - steps * intervalMs)
}

export function calculateNextRunTime(
  task: ScheduledTask,
  options: { fromDate?: Date; intervalBase?: Date } = {}
): Date | undefined {
  const { trigger } = task
  const now = options.fromDate ?? new Date()
  const anchor =
    trigger.type === "interval" ? (options.intervalBase ?? intervalAnchor(task)) : undefined
  return skipExcludedDates(trigger, getRawNextRunAfter(trigger, now, anchor))
}

export function getRawNextRunAfter(
  trigger: TaskTrigger,
  reference: Date,
  scheduleAnchor?: Date
): Date | undefined {
  switch (trigger.type) {
    case "cron":
      return trigger.cronExpression
        ? getNextCronTime(trigger.cronExpression, reference, trigger.timezone, scheduleAnchor) ||
            undefined
        : undefined
    case "interval": {
      const { intervalMs } = trigger
      if (!intervalMs || intervalMs <= 0) return
      const anchor = (scheduleAnchor ?? reference).getTime()
      const steps = Math.max(1, Math.floor((reference.getTime() - anchor) / intervalMs) + 1)
      const next = anchor + steps * intervalMs
      return next <= maxTime ? new Date(next) : undefined
    }
    case "once":
      return trigger.runAt && trigger.runAt > reference ? trigger.runAt : undefined
    case "event":
      return undefined
    default:
      return undefined
  }
}

/** Move a recurring slot off its excluded dates, staying on the schedule's own grid. */
export function skipExcludedDates(
  trigger: TaskTrigger,
  candidate: Date | undefined
): Date | undefined {
  if (trigger.type !== "cron" && trigger.type !== "interval") return candidate
  return advancePastExcludedDates(
    candidate,
    (notBefore, excludedSlot) =>
      getRawNextRunAfter(trigger, new Date(notBefore.getTime() - 1), excludedSlot),
    trigger.excludedDates,
    trigger.timezone
  )
}
