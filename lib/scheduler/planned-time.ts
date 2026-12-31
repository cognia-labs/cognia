/**
 * What a run that starts late is told about time (ADR-0288 §16).
 *
 * "Summarise yesterday's work" means another day when Monday's run happens on
 * Wednesday. The run is told when it was planned for, in the task's own time
 * zone, and when it really began, so the model can tell the two apart.
 */

import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

import { hostTimeZone } from "./cron-parser"
import { isManualTrigger } from "./runtime-policy"

/** A start this close to its time is on time, unless the day changed between. */
const LATE_MS = 60_000

function wallClock(date: Date, timeZone: string): { day: string; text: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "long",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      // Says which of the two 01:30s it was on the night the clocks go back.
      timeZoneName: "longOffset",
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, value])
  )
  const day = `${parts.year}-${parts.month}-${parts.day}`
  return {
    day,
    text: `${day} ${parts.hour}:${parts.minute} ${parts.timeZoneName} (${parts.weekday})`,
  }
}

/**
 * The note for a run that began after its planned time, or `null` when it
 * began on time, was started by a person, or had no planned time.
 */
export function plannedTimeNote(
  task: Pick<ScheduledTask, "trigger">,
  execution: Pick<TaskExecution, "scheduledFor" | "triggerSource">,
  startedAt: Date = new Date()
): string | null {
  const { scheduledFor, triggerSource } = execution
  if (!scheduledFor || isManualTrigger(triggerSource)) return null
  const late = startedAt.getTime() - scheduledFor.getTime()
  if (late <= 0) return null
  const timeZone = task.trigger.timezone || hostTimeZone()
  const planned = wallClock(scheduledFor, timeZone)
  const started = wallClock(startedAt, timeZone)
  if (late < LATE_MS && planned.day === started.day) return null
  return [
    "<planned_time>",
    `This run was planned for ${planned.text} and started late, at ${started.text}.`,
    `Time zone: ${timeZone}.`,
    'Read "now", "today", "yesterday" and similar words in the task from the planned time, unless the task says otherwise.',
    "</planned_time>",
  ].join("\n")
}

/** The task's instruction, followed by the note when the run is late. */
export function withPlannedTime(
  prompt: string,
  task: Pick<ScheduledTask, "trigger">,
  execution: Pick<TaskExecution, "scheduledFor" | "triggerSource">
): string {
  const note = plannedTimeNote(task, execution)
  return note ? `${prompt}\n\n${note}` : prompt
}
