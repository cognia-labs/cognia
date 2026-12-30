/**
 * Upcoming-occurrence projection — the shared data engine behind the scheduler
 * dashboard's calendar and timeline views.
 *
 * Given the active scheduled tasks and a forward window, it enumerates the
 * concrete future run instants for each task by expanding its trigger:
 *   - `cron`     → {@link getNextCronTimes} (timezone-aware)
 *   - `interval` → arithmetic stepping from the task's next anchor
 *   - `once`     → the single `runAt`, if it falls inside the window
 *   - `event`    → skipped (no deterministic schedule)
 *
 * Only `active` tasks are projected; paused / disabled / expired tasks have no
 * future runs. Per-task enumeration is capped so a high-frequency cron (e.g.
 * "every minute") cannot blow up the result set.
 */

import { maxTime } from "date-fns/constants"
import { overrideThroughMs } from "./occurrence"
import type { ScheduledTask, ScheduledTaskStatus, ScheduledTaskType } from "@/types/scheduler"
import type { ScheduledItemKind, UnifiedScheduledItem } from "@/types/scheduler/unified"
import {
  getNextCronSequences,
  getNextCronTimes,
  parseCronExpression,
  type CronSequence,
} from "./cron-parser"
import { isExcludedDate, startOfNextDateInTimezone } from "./runtime-policy"
import { projectionLimits, type TaskProjection } from "./sources/app-task-mapper"

/** A single projected future run of a task. */
export interface Occurrence {
  /**
   * Routing id. App-only projections carry the `ScheduledTask` id; unified
   * projections carry the `unifiedId`, so the surface that renders them can
   * hand it straight back to the page's selection handler.
   */
  taskId: string
  taskName: string
  taskType: ScheduledTaskType
  triggerType: ScheduledTask["trigger"]["type"]
  status: ScheduledTaskStatus
  /**
   * Which source scheduled this run — drives the per-kind accent in the
   * calendar and agenda. App-only projections report `app`/`plugin`.
   */
  kind: ScheduledItemKind
  /** The instant this run is projected to fire. */
  date: Date
}

export interface OccurrenceWindow {
  /** Window start (defaults to "now" supplied by the caller). */
  from: Date
  /** Window length in days (exclusive upper bound). */
  days: number
  /** Hard cap on occurrences enumerated per task. Defaults to 100. */
  maxPerTask?: number
}

const DEFAULT_MAX_PER_TASK = 100
function windowEndAfterDays(from: Date, days: number) {
  const end = new Date(from)
  end.setDate(from.getDate() + days)
  return end
}

type ScheduleSpec = UnifiedScheduledItem["triggerSummary"] & { nextRunAtMs?: number }
export type FireSequence = CronSequence

function everyUnit(field: string): number | undefined {
  const match = /^\*(?:\/(\d+))?$/.exec(field)
  if (!match) return
  const step = Number(match[1] ?? 1)
  if (step > 0 && 60 % step === 0) return step
}

function regularCronStep(spec: ScheduleSpec): number | undefined {
  if (!spec.cron || spec.cronDialect) return
  const parts = parseCronExpression(spec.cron)
  if (
    !parts ||
    [parts.hour, parts.dayOfMonth, parts.month, parts.dayOfWeek].some((field) => field !== "*")
  )
    return
  const secondStep = parts.seconds && everyUnit(parts.seconds)
  if (secondStep && parts.minute === "*") return secondStep * 1000
  if (parts.seconds && parts.seconds !== "0") return
  const minuteStep = everyUnit(parts.minute)
  if (minuteStep && 15 % minuteStep === 0) return minuteStep * 60_000
}

export function scheduleProjection(
  spec: ScheduleSpec,
  from: number,
  until: number,
  maxPerTask: number
) {
  const limit = Math.min(maxPerTask, spec.remainingRuns ?? Infinity)
  const sequences: FireSequence[] = []
  if (limit <= 0) return { sequences, count: 0 }
  const end = Math.min(until, spec.endAtMs ?? Infinity)
  const override = spec.nextRunOverrideMs
  const cursor = spec.nextRunAtMs
  const after = Math.max(
    cursor === from ? from - 1 : from,
    (cursor ?? -Infinity) - 1,
    override === undefined ? -Infinity : overrideThroughMs(override, spec.replacesSlotMs)
  )
  const recurring = spec.type === "interval" || spec.type === "cron"
  const single = recurring
    ? override
    : spec.type === "once"
      ? (override ?? cursor ?? spec.runAtMs)
      : cursor
  const step =
    spec.type === "interval"
      ? spec.intervalMs
      : spec.type === "cron"
        ? regularCronStep(spec)
        : undefined
  const anchor =
    step && spec.type === "cron"
      ? getNextCronTimes(
          spec.cron!,
          1,
          new Date(after),
          spec.timezone,
          Number.isFinite(end) ? new Date(end) : undefined,
          spec.cronDialect
        )[0]?.getTime()
      : (spec.replacesSlotMs ??
        (override === undefined ? cursor : undefined) ??
        (spec.intervalAnchorMs !== undefined && step
          ? spec.intervalAnchorMs + step
          : (cursor ?? from)))
  let remaining = limit
  const add = (first: number, step = 0, count = 1) => {
    sequences.push({ first, step, count })
    remaining -= count
  }
  if (remaining > 0 && single !== undefined && single >= from && single < end) add(single)
  const lower = Math.max(from, after + 1)
  if (recurring && remaining > 0 && lower < end) {
    if (step && step > 0 && anchor !== undefined) {
      const seriesEnd = Math.min(end, maxTime + 1)
      let first = anchor + Math.max(0, Math.ceil((lower - anchor) / step)) * step
      while (first < seriesEnd && remaining > 0) {
        const nextDate =
          spec.excludedDates?.length && first + step < seriesEnd
            ? startOfNextDateInTimezone(new Date(first), spec.timezone)
            : undefined
        const segmentEnd = nextDate ? Math.min(seriesEnd, nextDate.getTime()) : seriesEnd
        const count = Math.ceil((segmentEnd - first) / step)
        if (
          !spec.excludedDates?.length ||
          !isExcludedDate(new Date(first), spec.excludedDates, spec.timezone)
        )
          add(first, step, Math.min(remaining, count))
        first += count * step
      }
    } else if (spec.type === "cron" && spec.cron) {
      const excludeDate = spec.excludedDates?.length
        ? (date: Date) => isExcludedDate(date, spec.excludedDates, spec.timezone)
        : undefined
      const runs = getNextCronSequences(
        spec.cron,
        remaining,
        new Date(lower - 1),
        spec.timezone,
        Number.isFinite(end) ? new Date(end - 1) : undefined,
        spec.cronDialect,
        { excludeDate, scheduleAnchor: new Date(after) }
      )
      // A spring-forward slot armed before the jump can be absent from a fresh cron walk.
      if (cursor === lower && runs[0]?.first !== cursor && !excludeDate?.(new Date(cursor)))
        add(cursor)
      for (const { first, step, count } of runs) {
        if (remaining <= 0) break
        add(first, step, Math.min(remaining, count))
      }
    } else if (cursor !== undefined && cursor >= from && cursor < end && cursor !== single)
      add(cursor)
  }
  return {
    sequences,
    count: limit === Infinity ? sequences.reduce((sum, x) => sum + x.count, 0) : limit - remaining,
  }
}

export function expandSchedule(
  spec: ScheduleSpec,
  from: Date,
  windowEnd: Date | undefined,
  maxPerTask: number
): Date[] {
  const { sequences } = scheduleProjection(
    spec,
    from.getTime(),
    windowEnd?.getTime() ?? Infinity,
    maxPerTask
  )
  return sequences.flatMap(({ first, step, count }) =>
    Array.from({ length: count }, (_, i) => new Date(first + i * step))
  )
}

export function unifiedOccurrence(item: UnifiedScheduledItem, date: Date): Occurrence {
  return {
    taskId: item.unifiedId,
    taskName: item.name,
    taskType: "custom",
    triggerType: item.triggerSummary.type,
    status: "active",
    kind: item.kind,
    date,
  }
}

/**
 * Cross-source projection over every registered scheduler source.
 *
 * The calendar and agenda used to receive the app-only `ScheduledTask[]`, so a
 * workspace whose schedule was mostly workflow triggers and backups rendered
 * an almost-empty month. They now project every source through the same
 * expansion, and each occurrence carries its `kind` so the surface can tint
 * the row by origin.
 *
 * Only `active` items are projected — a paused workflow trigger has no next
 * run, exactly as a paused app task has none. Items whose source reports a
 * `nextRunAt` but no expandable trigger (event-driven rows, opaque OS tasks)
 * still contribute that single known instant, so an OS-scheduled task is not
 * silently missing from the month.
 */
export function computeUnifiedOccurrences(
  items: readonly UnifiedScheduledItem[],
  window: OccurrenceWindow
): Occurrence[] {
  const { from, days } = window
  const maxPerTask = window.maxPerTask ?? DEFAULT_MAX_PER_TASK
  const windowEnd = windowEndAfterDays(from, days)
  const out: Occurrence[] = []

  for (const item of items) {
    if (item.status !== "active") continue
    const dates = expandSchedule(
      { ...item.triggerSummary, nextRunAtMs: item.nextRunAt },
      from,
      windowEnd,
      maxPerTask
    )
    for (const date of dates) out.push(unifiedOccurrence(item, date))
  }

  out.sort((a, b) => {
    const d = a.date.getTime() - b.date.getTime()
    if (d !== 0) return d
    const n = a.taskName.localeCompare(b.taskName)
    if (n !== 0) return n
    return a.taskId.localeCompare(b.taskId)
  })

  return out
}

export function projectTaskFireTimes(task: TaskProjection, count: number, from?: Date): Date[] {
  return projectTriggerFireTimes(task.trigger, count, {
    from,
    nextRunAt: task.nextRunAt,
    ...projectionLimits(task),
  })
}

/**
 * The next `count` fire times of ONE trigger, through the same expansion the
 * calendar uses, so "what the form previews" and "what the agenda shows" can
 * never disagree.
 *
 * For the surfaces that describe a trigger before (or without) a unified item:
 * the task form while it is being written, the agent's confirmation, the
 * agent's `inspect` answer. An `event` trigger has no schedule and returns
 * nothing; a `once` trigger returns its instant if it is still ahead.
 */
export function projectTriggerFireTimes(
  trigger: ScheduledTask["trigger"],
  count: number,
  options: {
    from?: Date
    nextRunAt?: Date
    endAtMs?: number
    remainingRuns?: number
    intervalAnchorMs?: number
  } = {}
): Date[] {
  if (!Number.isSafeInteger(count) || count <= 0) return []
  const from = options.from ?? new Date()
  const runAt =
    trigger.type === "once" && trigger.runAt !== undefined ? new Date(trigger.runAt) : undefined
  return expandSchedule(
    {
      type: trigger.type,
      cron: trigger.type === "cron" ? trigger.cronExpression : undefined,
      intervalMs: trigger.type === "interval" ? trigger.intervalMs : undefined,
      runAtMs: runAt && !Number.isNaN(runAt.getTime()) ? runAt.getTime() : undefined,
      timezone: trigger.timezone,
      excludedDates: trigger.excludedDates,
      nextRunOverrideMs: trigger.nextRunOverride?.runAt.getTime(),
      replacesSlotMs: trigger.nextRunOverride?.replacesSlot?.getTime(),
      nextRunAtMs: options.nextRunAt?.getTime(),
      intervalAnchorMs: options.intervalAnchorMs,
      endAtMs: options.endAtMs,
      remainingRuns: options.remainingRuns,
    },
    from,
    undefined,
    count
  ).slice(0, count)
}

/** A day bucket of occurrences (local calendar day). */
export interface OccurrenceDay {
  /** Local `YYYY-MM-DD` key. */
  key: string
  /** Midnight (local) of the day. */
  date: Date
  occurrences: Occurrence[]
}

/** Local `YYYY-MM-DD` key for a date (used to bucket occurrences by day). */
export { toLocalDateInput as dayKey } from "./task-edit"
import { toLocalDateInput as dayKey } from "./task-edit"

/**
 * Group a sorted occurrence list into per-day buckets (ascending). Input is
 * assumed already sorted (as returned by {@link computeUnifiedOccurrences}).
 */
export function groupOccurrencesByDay(occurrences: Occurrence[]): OccurrenceDay[] {
  const days: OccurrenceDay[] = []
  let current: OccurrenceDay | null = null

  for (const occ of occurrences) {
    const key = dayKey(occ.date)
    if (!current || current.key !== key) {
      const midnight = new Date(occ.date)
      midnight.setHours(0, 0, 0, 0)
      current = { key, date: midnight, occurrences: [] }
      days.push(current)
    }
    current.occurrences.push(occ)
  }

  return days
}

/**
 * Every projected run of a single task inside one bucket (normally one day).
 * Collapsing per task is what keeps a high-frequency trigger (every 5 minutes)
 * from rendering as N visually identical rows in the calendar / timeline.
 */
export interface OccurrenceTaskGroup {
  taskId: string
  taskName: string
  taskType: ScheduledTaskType
  triggerType: ScheduledTask["trigger"]["type"]
  status: ScheduledTaskStatus
  kind: ScheduledItemKind
  /** Ascending, de-duplicated run instants for this task in the bucket. */
  times: Date[]
}

/**
 * Collapse a sorted occurrence list into one entry per task, preserving the
 * input order (i.e. groups are ordered by each task's earliest run). Exact
 * duplicate instants for the same task are dropped — two triggers can project
 * onto the same minute, and the user should see that run once.
 */
export function groupOccurrencesByTask(occurrences: Occurrence[]): OccurrenceTaskGroup[] {
  const byTask = new Map<string, OccurrenceTaskGroup>()

  for (const occ of occurrences) {
    const existing = byTask.get(occ.taskId)
    if (!existing) {
      byTask.set(occ.taskId, {
        taskId: occ.taskId,
        taskName: occ.taskName,
        taskType: occ.taskType,
        triggerType: occ.triggerType,
        status: occ.status,
        kind: occ.kind,
        times: [occ.date],
      })
      continue
    }
    if (existing.times.at(-1)?.getTime() === occ.date.getTime()) continue
    existing.times.push(occ.date)
  }

  return Array.from(byTask.values())
}

/** Map of `YYYY-MM-DD` → occurrence count, for calendar density rendering. */
export function countOccurrencesByDay(occurrences: Occurrence[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const occ of occurrences) {
    const key = dayKey(occ.date)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}
