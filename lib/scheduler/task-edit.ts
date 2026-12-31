import type {
  ScheduledTask,
  CreateScheduledTaskInput,
  UpdateScheduledTaskInput,
  TaskClearField,
  TaskTrigger,
} from "@/types/scheduler"
import type { TaskProjection } from "./sources/app-task-mapper"
import { intervalAnchor } from "./lifecycle-plan"

export function sameTaskCadence(a: TaskTrigger, b: TaskTrigger): boolean {
  return (
    a.type === b.type &&
    a.intervalMs === b.intervalMs &&
    a.cronExpression === b.cronExpression &&
    a.runAt?.getTime() === b.runAt?.getTime() &&
    a.timezone === b.timezone
  )
}

function changedFields(before: object, after: object): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => JSON.stringify(Reflect.get(before, key)) !== JSON.stringify(Reflect.get(after, key))
  )
}

export function sameTaskTrigger(a: TaskTrigger, b: TaskTrigger): boolean {
  return changedFields(a, b).length === 0
}

export function keepsTaskCursor(a: TaskTrigger, b: TaskTrigger): boolean {
  return changedFields(a, b).every((field) => field === "jitterMs" || field === "dependsOn")
}

export function previewTaskTiming(
  task: Partial<TaskProjection> | undefined,
  trigger: TaskTrigger,
  mode: "patch" | "replace"
) {
  const timing = task?.trigger && sameTaskCadence(task.trigger, trigger) ? task : undefined
  const override = timing?.trigger?.nextRunOverride
  const proposed =
    mode === "patch" && override ? { ...trigger, nextRunOverride: override } : trigger
  const unchanged = timing?.trigger && keepsTaskCursor(timing.trigger, proposed)
  const nextRunAt = unchanged ? timing?.nextRunAt : proposed.nextRunOverride?.runAt
  const intervalAnchorMs =
    timing?.intervalAnchorMs ??
    (!nextRunAt && proposed.type === "interval" && timing?.createdAt
      ? intervalAnchor({
          trigger: proposed,
          createdAt: timing.createdAt,
          nextRunAt: timing.nextRunAt,
        }).getTime()
      : undefined)
  return {
    trigger: proposed,
    nextRunAt,
    intervalAnchorMs,
    createdAt: timing?.createdAt,
    runCount: task?.runCount,
  }
}

export function toLocalDateInput(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, "0")
  const d = String(date.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

export function toLocalTimeInput(date: Date): string {
  const h = String(date.getHours()).padStart(2, "0")
  const min = String(date.getMinutes()).padStart(2, "0")
  return `${h}:${min}`
}

export function readLocalInstant(date: string, time: string, original?: Date): Date {
  if (original && toLocalDateInput(original) === date && toLocalTimeInput(original) === time)
    return original
  return new Date(`${date}T${time}`)
}

export function buildTaskEditPatch(
  before: CreateScheduledTaskInput,
  after: CreateScheduledTaskInput
): UpdateScheduledTaskInput {
  const patch: UpdateScheduledTaskInput = {}
  const clearFields: TaskClearField[] = []
  if (before.name !== after.name) patch.name = after.name
  if (before.endAt?.getTime() !== after.endAt?.getTime()) patch.endAt = after.endAt ?? null
  if (JSON.stringify(before.payload) !== JSON.stringify(after.payload))
    patch.payload = after.payload
  for (const key of ["description", "tags", "onSuccessTaskIds", "onFailureTaskIds"] as const) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue
    if (!after[key]?.length) clearFields.push(key)
    else Object.assign(patch, { [key]: after[key] })
  }
  for (const group of ["trigger", "config", "notification"] as const) {
    const previous: Record<string, unknown> = { ...before[group] }
    const current: Record<string, unknown> = { ...after[group] }
    const changed: Record<string, unknown> = {}
    for (const key of changedFields(previous, current)) {
      if (current[key] === undefined) clearFields.push(`${group}.${key}` as TaskClearField)
      else changed[key] = current[key]
    }
    if (Object.keys(changed).length) patch[group] = changed
  }
  if (clearFields.length) patch.clearFields = clearFields
  return patch
}

const clearable = new Set<TaskClearField>([
  "description",
  "tags",
  "onSuccessTaskIds",
  "onFailureTaskIds",
  "trigger.eventSource",
  "trigger.outcomes",
  "trigger.eventType",
  "trigger.intervalMs",
  "trigger.cronExpression",
  "trigger.runAt",
  "trigger.dependsOn",
  "trigger.timezone",
  "trigger.jitterMs",
  "trigger.excludedDates",
  "trigger.nextRunOverride",
  "notification.onProgress",
  "notification.channels",
  "notification.webhookUrl",
  "notification.imTarget",
  "notification.notifyOnlyOnChange",
  "notification.dueReminder",
  "config.maxRetryDelay",
  "config.missedRunPolicy",
  "config.maxMissedRuns",
  "config.allowConcurrent",
  "config.overlapPolicy",
  "config.maxQueueSize",
  "config.queueRetentionMs",
  "config.maxRuns",
  "config.stopCondition",
  "config.conditions",
  "config.catchupWindowMs",
  "config.pauseAfterConsecutiveFailures",
])

export function applyTaskEdit(
  task: ScheduledTask,
  input: UpdateScheduledTaskInput,
  replace?: boolean
): Partial<ScheduledTask>
export function applyTaskEdit(
  task: CreateScheduledTaskInput,
  input: UpdateScheduledTaskInput,
  replace?: boolean
): Partial<CreateScheduledTaskInput>
export function applyTaskEdit(
  task: CreateScheduledTaskInput,
  input: UpdateScheduledTaskInput,
  replace = false
): Partial<CreateScheduledTaskInput> {
  const patch: Partial<CreateScheduledTaskInput> = {}
  for (const key of [
    "name",
    "description",
    "status",
    "tags",
    "onSuccessTaskIds",
    "onFailureTaskIds",
  ] as const) {
    if (input[key] !== undefined) Object.assign(patch, { [key]: input[key] })
  }
  if (input.endAt !== undefined) patch.endAt = input.endAt ?? undefined
  if (input.projectId !== undefined) patch.projectId = input.projectId ?? undefined
  if (input.trigger) {
    const type = input.trigger.type ?? task.trigger.type
    let base: CreateScheduledTaskInput["trigger"] = { type }
    if (!replace) {
      if (type === task.trigger.type) base = task.trigger
      else {
        const { dependsOn, timezone, jitterMs, excludedDates } = task.trigger
        base = {
          type,
          dependsOn,
          timezone,
          ...(type === "cron" || type === "interval" ? { jitterMs, excludedDates } : {}),
        }
      }
    }
    patch.trigger = { ...base, ...input.trigger }
  }
  if (input.config) patch.config = { ...task.config, ...input.config }
  if (input.notification) patch.notification = { ...task.notification, ...input.notification }
  for (const field of input.clearFields ?? []) {
    if (!clearable.has(field)) throw new Error(`Unknown field to clear: ${field}`)
    const [scope, key] = field.split(".")
    if (scope === "trigger" || scope === "config" || scope === "notification") {
      const group = { ...(patch[scope] ?? task[scope]) }
      Reflect.deleteProperty(group, key)
      Object.assign(patch, { [scope]: group })
    } else Object.assign(patch, { [field]: undefined })
  }
  return patch
}
