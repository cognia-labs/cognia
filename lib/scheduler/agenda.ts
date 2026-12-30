import type { UnifiedScheduledItem } from "@/types/scheduler/unified"
import {
  dayKey,
  scheduleProjection,
  unifiedOccurrence,
  type FireSequence,
  type Occurrence,
  type OccurrenceDay,
} from "./upcoming-occurrences"

export const AGENDA_DAYS = 14

export interface AgendaEntry {
  first: Occurrence
  last: Occurrence
  count: number
  truncated: boolean
}

interface AgendaDay extends OccurrenceDay {
  entries: AgendaEntry[]
  count: number
  truncated: boolean
}

export interface Agenda {
  days: AgendaDay[]
  readonly occurrences: Occurrence[]
  countsByDay: Map<string, number>
  totalCount: number
  truncated: boolean
  next?: Occurrence
}

function compare(a: Occurrence, b: Occurrence) {
  return (
    a.date.getTime() - b.date.getTime() ||
    a.taskName.localeCompare(b.taskName) ||
    a.taskId.localeCompare(b.taskId)
  )
}

function emptyDay(date: Date) {
  const series = new Map<AgendaEntry, FireSequence[]>()
  let expanded: Occurrence[] | undefined
  const day: AgendaDay = {
    key: dayKey(date),
    date,
    count: 0,
    entries: [],
    truncated: false,
    get occurrences() {
      if (!expanded) {
        const rows: Occurrence[] = []
        for (const entry of this.entries) {
          for (const { first, count, step } of series.get(entry)!) {
            for (let i = 0; i < count; i++) {
              rows.push({ ...entry.first, date: new Date(first + i * step) })
            }
          }
        }
        expanded = rows.sort(compare)
      }
      return expanded
    },
  }
  return { day, series }
}

export function buildAgenda(
  items: readonly UnifiedScheduledItem[],
  options: { now: number; days?: number; maxPerTask?: number }
): Agenda {
  const midnight = new Date(options.now)
  midnight.setHours(0, 0, 0, 0)
  const boundaries = Array.from({ length: (options.days ?? AGENDA_DAYS) + 1 }, (_, offset) => {
    const date = new Date(midnight)
    date.setDate(date.getDate() + offset)
    return date
  })
  const buckets = boundaries.slice(0, -1).map(emptyDay)
  const until = boundaries.at(-1)!.getTime()
  for (const item of items) {
    if (item.status !== "active") continue
    const capacity = options.maxPerTask ?? Infinity
    const projection = scheduleProjection(
      { ...item.triggerSummary, nextRunAtMs: item.nextRunAt },
      options.now,
      until,
      capacity + 1
    )
    let remaining = Math.min(capacity, projection.count)
    let index = 0
    let offset = 0
    for (const [dayIndex, { day, series }] of buckets.entries()) {
      if (remaining <= 0) break
      const stop = boundaries[dayIndex + 1].getTime()
      const parts: FireSequence[] = []
      const before = remaining
      while (remaining > 0) {
        const run = projection.sequences[index]
        const first = run.first + offset * run.step
        if (first >= stop) break
        const untilMidnight = run.step ? Math.ceil((stop - first) / run.step) : 1
        const size = Math.min(remaining, run.count - offset, untilMidnight)
        parts.push(size === run.count ? run : { first, step: run.step, count: size })
        remaining -= size
        offset += size
        if (offset === run.count) {
          index++
          offset = 0
        }
      }
      if (!parts.length) continue
      const count = before - remaining
      const first = unifiedOccurrence(item, new Date(parts[0].first))
      const tail = parts.at(-1)!
      const last =
        count === 1
          ? first
          : unifiedOccurrence(item, new Date(tail.first + (tail.count - 1) * tail.step))
      const truncated = remaining === 0 && projection.count > capacity
      const entry = { first, last, count, truncated }
      day.entries.push(entry)
      day.count += count
      day.truncated ||= truncated
      series.set(entry, parts)
    }
  }
  const days = buckets.map((x) => x.day).filter((day) => day.count > 0)
  for (const day of days) day.entries.sort((a, b) => compare(a.first, b.first))
  let expanded: Occurrence[] | undefined
  return {
    days,
    get occurrences() {
      return (expanded ??= ([] as Occurrence[]).concat(...days.map((day) => day.occurrences)))
    },
    countsByDay: new Map(days.map((day) => [day.key, day.count])),
    totalCount: days.reduce((sum, day) => sum + day.count, 0),
    truncated: days.some((day) => day.truncated),
    next: days[0]?.entries[0]?.first,
  }
}

export function groupDayByItem(day: AgendaDay): AgendaEntry[] {
  return day.entries
}
