/**
 * Scheduler trigger normalization and validation.
 * This module is used by scheduler-core entry points (create/update/import)
 * so validation behavior is consistent across UI and programmatic flows.
 */

import { maxTime } from "date-fns/constants"
import {
  TASK_EVENT_OUTCOMES,
  type ScheduledTaskStatus,
  type TaskEventOutcome,
  type TaskNextRunOverride,
  type TaskTrigger,
} from "@/types/scheduler"
import { validateCronExpression } from "./cron-parser"
import { OCCURRENCE_RESOLUTION_MS } from "./occurrence"
import { validateExcludedDates } from "./runtime-policy"
import { SchedulerError } from "./errors"

interface NormalizeTaskTriggerOptions {
  now?: Date
  status?: ScheduledTaskStatus
}

/** Clamp jitter to a non-negative integer; invalid / zero values drop to undefined. */
function normalizeJitterMs(jitterMs?: number): number | undefined {
  const value = Number(jitterMs)
  if (!Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

function normalizeDependsOn(dependsOn?: string[]): string[] | undefined {
  if (!Array.isArray(dependsOn) || dependsOn.length === 0) {
    return undefined
  }

  const unique = Array.from(
    new Set(dependsOn.map((taskId) => String(taskId).trim()).filter((taskId) => taskId.length > 0))
  )
  return unique.length > 0 ? unique : undefined
}

function normalizeTriggerExcludedDates(
  triggerType: "cron" | "interval",
  excludedDates?: string[]
): string[] | undefined {
  if (!excludedDates) return undefined
  if (!Array.isArray(excludedDates)) {
    throw SchedulerError.invalidTrigger("excludedDates must be an array of YYYY-MM-DD strings", {
      triggerType,
      field: "excludedDates",
    })
  }
  const result = validateExcludedDates(excludedDates)
  if (!result.valid) {
    throw SchedulerError.invalidTrigger(
      `Invalid excluded date "${result.invalidDate}": expected YYYY-MM-DD`,
      {
        triggerType,
        field: "excludedDates",
        value: result.invalidDate,
      }
    )
  }
  return result.normalized
}

function normalizeNextRunOverride(override?: TaskNextRunOverride): TaskNextRunOverride | undefined {
  if (!override) return undefined
  const runAt = override.runAt instanceof Date ? override.runAt : new Date(override.runAt)
  if (Number.isNaN(runAt.getTime())) return undefined
  const replacesSlot =
    override.replacesSlot === undefined
      ? undefined
      : override.replacesSlot instanceof Date
        ? override.replacesSlot
        : new Date(override.replacesSlot)
  return {
    runAt,
    ...(replacesSlot && !Number.isNaN(replacesSlot.getTime()) ? { replacesSlot } : {}),
  }
}

/** In one order, and nothing for the default, so equal triggers compare equal. */
function normalizeOutcomes(outcomes?: TaskEventOutcome[]): TaskEventOutcome[] | undefined {
  if (outcomes === undefined) return undefined
  const invalid = (message: string) =>
    SchedulerError.invalidTrigger(message, {
      triggerType: "event",
      field: "outcomes",
      value: outcomes,
    })
  if (!Array.isArray(outcomes) || outcomes.length === 0) {
    throw invalid("Event trigger outcomes must name at least one outcome")
  }
  const unknown = outcomes.find((outcome) => !TASK_EVENT_OUTCOMES.includes(outcome))
  if (unknown !== undefined) throw invalid(`Unknown event outcome "${String(unknown)}"`)
  const chosen = TASK_EVENT_OUTCOMES.filter((outcome) => outcomes.includes(outcome))
  return chosen.length === 1 && chosen[0] === "success" ? undefined : chosen
}

export function isValidTimezone(timezone: string): boolean {
  try {
    // Throws RangeError for unknown IANA timezone names.
    Intl.DateTimeFormat("en-US", { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

export function normalizeTaskTrigger(
  trigger: TaskTrigger,
  options: NormalizeTaskTriggerOptions = {}
): TaskTrigger {
  if (!trigger || typeof trigger !== "object" || !trigger.type) {
    throw SchedulerError.invalidTrigger("Trigger payload is required")
  }

  const now = options.now ?? new Date()
  const dependsOn = normalizeDependsOn(trigger.dependsOn)

  switch (trigger.type) {
    case "cron": {
      const cronExpression = String(trigger.cronExpression || "").trim()
      if (!cronExpression) {
        throw SchedulerError.invalidTrigger("Cron trigger requires cronExpression", {
          triggerType: "cron",
          field: "cronExpression",
        })
      }

      const validation = validateCronExpression(cronExpression)
      if (!validation.valid) {
        throw SchedulerError.invalidCron(cronExpression, validation.error)
      }

      const timezone = trigger.timezone ? String(trigger.timezone).trim() : undefined
      if (timezone && !isValidTimezone(timezone)) {
        throw SchedulerError.invalidTimezone(timezone)
      }

      const excludedDates = normalizeTriggerExcludedDates("cron", trigger.excludedDates)
      const nextRunOverride = normalizeNextRunOverride(trigger.nextRunOverride)

      return {
        type: "cron",
        cronExpression,
        timezone,
        dependsOn,
        jitterMs: normalizeJitterMs(trigger.jitterMs),
        ...(excludedDates ? { excludedDates } : {}),
        ...(nextRunOverride ? { nextRunOverride } : {}),
      }
    }

    case "interval": {
      const intervalMs = Math.floor(Number(trigger.intervalMs))
      if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw SchedulerError.invalidTrigger("Interval trigger requires intervalMs > 0", {
          triggerType: "interval",
          field: "intervalMs",
          value: trigger.intervalMs,
        })
      }
      // A slot is identified to the second (`scheduledOccurrenceExecutionId`),
      // so two slots closer than that share one identity: both spent the run
      // budget and only the first ran. Refuse the precision rather than merge.
      if (intervalMs < OCCURRENCE_RESOLUTION_MS) {
        throw SchedulerError.invalidTrigger(
          `Interval trigger requires intervalMs >= ${OCCURRENCE_RESOLUTION_MS}`,
          { triggerType: "interval", field: "intervalMs", value: trigger.intervalMs }
        )
      }

      const timezone = trigger.timezone ? String(trigger.timezone).trim() : undefined
      if (timezone && !isValidTimezone(timezone)) {
        throw SchedulerError.invalidTimezone(timezone)
      }
      if (now.getTime() + intervalMs > maxTime) {
        throw SchedulerError.invalidTrigger(
          "intervalMs places the first run outside the supported date range",
          {
            triggerType: "interval",
            field: "intervalMs",
            value: trigger.intervalMs,
          }
        )
      }
      const excludedDates = normalizeTriggerExcludedDates("interval", trigger.excludedDates)
      const nextRunOverride = normalizeNextRunOverride(trigger.nextRunOverride)

      return {
        type: "interval",
        intervalMs,
        ...(timezone ? { timezone } : {}),
        dependsOn,
        jitterMs: normalizeJitterMs(trigger.jitterMs),
        ...(excludedDates ? { excludedDates } : {}),
        ...(nextRunOverride ? { nextRunOverride } : {}),
      }
    }

    case "once": {
      const rawRunAt = trigger.runAt
      const runAt = rawRunAt instanceof Date ? rawRunAt : rawRunAt ? new Date(rawRunAt) : undefined

      if (!runAt || Number.isNaN(runAt.getTime())) {
        throw SchedulerError.invalidTrigger("One-time trigger requires a valid runAt", {
          triggerType: "once",
          field: "runAt",
          value: rawRunAt,
        })
      }

      if (runAt <= now && (options.status ?? "active") === "active") {
        throw SchedulerError.invalidTrigger("One-time trigger runAt must be in the future", {
          triggerType: "once",
          field: "runAt",
          value: runAt.toISOString(),
        })
      }

      return {
        type: "once",
        runAt,
        timezone: trigger.timezone ? String(trigger.timezone).trim() : undefined,
        dependsOn,
      }
    }

    case "event": {
      const eventType = String(trigger.eventType || "").trim()
      if (!eventType) {
        throw SchedulerError.invalidTrigger("Event trigger requires eventType", {
          triggerType: "event",
          field: "eventType",
        })
      }

      const outcomes = normalizeOutcomes(trigger.outcomes)
      return {
        type: "event",
        eventType,
        eventSource: trigger.eventSource ? String(trigger.eventSource).trim() : undefined,
        ...(outcomes ? { outcomes } : {}),
        dependsOn,
      }
    }

    default:
      throw SchedulerError.invalidTrigger(
        `Unsupported trigger type: ${(trigger as TaskTrigger).type}`,
        {
          triggerType: (trigger as TaskTrigger).type,
        }
      )
  }
}
