import type { ScheduledTask, TaskTrigger } from "@/types/scheduler"
import { withEnvironmentChoice } from "@/lib/db/environment-ownership-upgrade"
import { taskImportRow, taskPayloadIssues } from "./task-wire"
import { normalizeConversationalTaskPayload } from "./conversational-task-authoring"
import { SchedulerError } from "./errors"
import { normalizeTaskTrigger } from "./trigger-normalizer"

export type { TaskVersion } from "./task-wire"

export type TaskWire = Omit<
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

function date(value: string | Date | undefined): Date | undefined {
  if (value === undefined) return undefined
  const parsed = value instanceof Date ? value : new Date(value)
  if (!(value instanceof Date || typeof value === "string") || !Number.isFinite(parsed.getTime())) {
    throw new Error("Invalid task date")
  }
  return parsed
}

type TriggerWire = Omit<Partial<TaskTrigger>, "runAt" | "nextRunOverride"> & {
  runAt?: string | Date
  nextRunOverride?: { runAt: string | Date; replacesSlot?: string | Date }
}

export function hydrateTrigger(trigger: TriggerWire): Partial<TaskTrigger> {
  const { runAt, nextRunOverride, ...fields } = trigger
  return {
    ...fields,
    ...(runAt !== undefined && { runAt: date(runAt) }),
    ...(nextRunOverride && {
      nextRunOverride: {
        runAt: date(nextRunOverride.runAt)!,
        ...(nextRunOverride.replacesSlot !== undefined && {
          replacesSlot: date(nextRunOverride.replacesSlot),
        }),
      },
    }),
  }
}

export function hydrateTask(task: TaskWire): ScheduledTask {
  return {
    ...task,
    ...(task.payload && { payload: withEnvironmentChoice(task.payload) }),
    trigger: hydrateTrigger(task.trigger) as TaskTrigger,
    ...(task.promotion && {
      promotion: { ...task.promotion, promotedAt: date(task.promotion.promotedAt)! },
    }),
    createdAt: date(task.createdAt)!,
    updatedAt: date(task.updatedAt)!,
    lastRunAt: date(task.lastRunAt),
    nextRunAt: date(task.nextRunAt),
    lastTerminalAt: date(task.lastTerminalAt),
    endAt: date(task.endAt),
  } as ScheduledTask
}

export interface TaskImportIssue {
  code:
    | "invalidJson"
    | "invalidFormat"
    | "duplicateId"
    | "invalidFields"
    | "invalidDate"
    | "missingFields"
    | "hostChanged"
    | "stale"
    | "owned"
    | "active"
    | "reference"
    | "project"
    | "deprecated"
    | "unsupported"
    | "rowFailed"
    | "timing"
    | "scheduleFailed"
    | "paused"
    | "unknown"
  row?: number
  name?: string
  detail?: string
}

class TaskImportError extends Error {
  constructor(
    message: string,
    readonly issues: TaskImportIssue[]
  ) {
    super(message)
  }
}

function legacyIssue(message: string): TaskImportIssue {
  const numbered = /^(?:task|row) (\d+): (.+)$/i.exec(message)
  const row = numbered ? { row: Number(numbered[1]) } : {}
  const text = numbered?.[2] ?? message
  if (text.startsWith("Duplicate task id: "))
    return { ...row, code: "duplicateId", detail: text.slice("Duplicate task id: ".length) }
  const fields = /^Invalid task fields: (.+)$/.exec(text)
  if (fields) return { ...row, code: "invalidFields", detail: fields[1] }
  if (text === "Missing task id or name") return { ...row, code: "missingFields" }
  if (text === "Invalid task date") return { ...row, code: "invalidDate" }
  if (text.startsWith("Invalid import format")) return { code: "invalidFormat" }
  if (text === "Scheduler host changed" || text === "The scheduler changed during import")
    return { code: "hostChanged" }
  if (text.startsWith("Tasks changed since preview")) return { code: "stale" }
  if (text.startsWith("Remove system scheduling or take back remote tasks"))
    return { code: "owned" }
  if (text.startsWith("Wait for active and queued tasks")) return { code: "active" }
  if (text.startsWith("The timing leader did not confirm replacement")) return { code: "timing" }
  const reference = /^Invalid task reference in "(.+)"$/.exec(text)
  if (reference) return { code: "reference", name: reference[1] }
  if (text === "invalid reference" || /dependency cycle|circular dependency/i.test(text))
    return { ...row, code: "reference" }
  if (text === "missing project" || text === "A referenced workspace no longer exists")
    return { ...row, code: "project" }
  const skipped = /^Skipped "(.+)": (.+)$/.exec(text)
  if (skipped) {
    const reason = skipped[2]
    const code = reason.startsWith("its workspace")
      ? "project"
      : reason.endsWith("is deprecated")
        ? "deprecated"
        : "unsupported"
    return { code, name: skipped[1] }
  }
  const failed = /^Failed to import task "(.+)": /.exec(text)
  if (failed) return { code: "rowFailed", name: failed[1] }
  const saved = /^Saved "(.+)"( paused)?, scheduling failed: /.exec(text)
  if (saved) return { code: saved[2] ? "paused" : "scheduleFailed", name: saved[1] }
  return { ...row, code: numbered ? "rowFailed" : "unknown" }
}

export function taskImportIssues(error: unknown): TaskImportIssue[] {
  if (error instanceof TaskImportError) return error.issues
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  return message.split("\n").map(legacyIssue)
}

export function parseTaskImport(
  input: unknown,
  purpose: "preview" | "commit" = "preview"
): { version: 1; tasks: ScheduledTask[] } {
  let value = input
  try {
    for (let i = 0; i < 2 && typeof value === "string"; i++) value = JSON.parse(value)
  } catch (error) {
    throw new TaskImportError(error instanceof Error ? error.message : "Invalid JSON", [
      { code: "invalidJson" },
    ])
  }
  if (
    !value ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("tasks" in value) ||
    !Array.isArray(value.tasks)
  ) {
    throw new TaskImportError(
      "Invalid import format: expected a version 1 document with a tasks array",
      [{ code: "invalidFormat" }]
    )
  }
  const errors: string[] = []
  const issues: TaskImportIssue[] = []
  const tasks: ScheduledTask[] = []
  const ids = new Set<string>()
  for (const [index, row] of value.tasks.entries()) {
    const fail = (issue: TaskImportIssue, message: string) => {
      issues.push({ ...issue, row: index + 1 })
      errors.push(`Task ${index + 1}: ${message}`)
    }
    const parsed = taskImportRow.safeParse(row)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => issue.path.join("."))
        .filter(Boolean)
        .join(", ")
      fail(
        detail ? { code: "invalidFields", detail } : { code: "rowFailed" },
        "Invalid task fields: " + detail
      )
    } else if (!row.id.trim() || !row.name.trim()) {
      fail({ code: "missingFields" }, "Missing task id or name")
    } else if (ids.has(row.id)) {
      fail({ code: "duplicateId", detail: row.id }, `Duplicate task id: ${row.id}`)
    } else {
      ids.add(row.id)
      let field = "date"
      try {
        const task = hydrateTask(parsed.data as unknown as TaskWire)
        field = "trigger"
        const trigger = normalizeTaskTrigger(task.trigger, { status: task.status })
        field = "payload"
        const payload = normalizeConversationalTaskPayload(task.type, task.payload)
        const fields = taskPayloadIssues(task.type, payload)
        if (fields.length) {
          const detail = fields.map((field) => "payload." + field).join(", ")
          fail({ code: "invalidFields", detail }, "Invalid task fields: " + detail)
        } else tasks.push(purpose === "commit" ? { ...task, payload, trigger } : task)
      } catch (error) {
        if (error instanceof SchedulerError) {
          const detail =
            typeof error.details?.field === "string" ? field + "." + error.details.field : field
          fail(
            { code: "invalidFields", detail },
            "Invalid task fields: " + parsed.data.type + "." + detail
          )
        } else fail({ code: "invalidDate" }, error instanceof Error ? error.message : String(error))
      }
    }
  }
  if (errors.length) throw new TaskImportError(errors.join("\n"), issues)
  return { version: 1, tasks }
}
