/**
 * Calendar events from the personal sources, on one clock.
 *
 * Each service says when an event is in its own way: `lark-cli calendar
 * +agenda` gives `start_time.datetime` with an offset, Google gives
 * `start.dateTime` with an offset or `start.date` for a whole day, and Graph
 * gives `start.dateTime` with NO offset beside a separate `timeZone` (UTC
 * unless the request asked for another). They are turned into instants here,
 * so events from two calendars can be compared; an event whose zone the
 * runtime does not know keeps its text and is compared with nothing, rather
 * than being read in the device's zone.
 */

import type { PersonalDataSourceId } from "./presets"

const DAY_MS = 86_400_000
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/
const HAS_OFFSET = /(?:z|[+-]\d{2}:?\d{2})$/i
const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/

type Row = Record<string, unknown>

function asRow(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined
}

function text(row: Row, keys: readonly string[]): string {
  for (const key of keys) {
    const value = row[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

/** The instant a clock in `timeZone` shows this wall time; undefined for a zone unknown here. */
function instantInZone(wall: number, timeZone: string): number | undefined {
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
  } catch {
    return undefined
  }
  const shownAt = (instant: number): number => {
    const parts = new Map(format.formatToParts(instant).map((p) => [p.type, Number(p.value)]))
    return Date.UTC(
      parts.get("year")!,
      parts.get("month")! - 1,
      parts.get("day")!,
      parts.get("hour")!,
      parts.get("minute")!,
      parts.get("second")!
    )
  }
  // The second pass settles an offset that changes between the two guesses.
  let instant = wall
  for (let pass = 0; pass < 2; pass += 1) instant += wall - shownAt(instant)
  return instant
}

export interface Moment {
  /** Epoch ms, when the value names one instant. */
  at?: number
  /** `YYYY-MM-DD`, when it names a whole day. */
  day?: string
  /** As the service wrote it. */
  raw: string
}

/** Read any of the date shapes the services use; undefined when there is none. */
export function parseMoment(value: unknown, zone?: string): Moment | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return { at: value > 1e11 ? value : value * 1000, raw: String(value) }
  }
  if (typeof value === "string") {
    const raw = value.trim()
    if (!raw) return undefined
    if (/^\d+(?:\.\d+)?$/.test(raw)) return parseMoment(Number(raw))
    if (DAY_ONLY.test(raw)) return { day: raw, raw }
    const wall = WALL_TIME.exec(raw)
    if (wall && zone && !HAS_OFFSET.test(raw)) {
      const [, y, mo, d, h, mi, s] = wall.map(Number)
      const at = instantInZone(Date.UTC(y, mo - 1, d, h, mi, s || 0), zone)
      return { ...(at !== undefined ? { at } : {}), raw: `${raw} ${zone}` }
    }
    const at = Date.parse(raw)
    return { ...(Number.isNaN(at) ? {} : { at }), raw }
  }
  const row = asRow(value)
  if (!row) return undefined
  const declared = text(row, ["timeZone", "timezone", "time_zone"]) || zone
  for (const key of ["dateTime", "datetime", "timestamp", "date"]) {
    const moment = parseMoment(row[key], declared)
    if (moment) return moment
  }
  return undefined
}

export interface CalendarEvent {
  sourceId: PersonalDataSourceId
  id: string
  /** The meeting's identity across calendar services, when the service gives one. */
  uid?: string
  title: string
  start?: Moment
  end?: Moment
  /** Whether it takes the person's time: a free or whole-day entry does not. */
  busy: boolean
}

function isDropped(row: Row): boolean {
  if (row.isCancelled === true || text(row, ["status"]).toLowerCase() === "cancelled") return true
  const mine = Array.isArray(row.attendees)
    ? row.attendees.map(asRow).find((attendee) => attendee?.self === true)
    : undefined
  const answers = [
    mine?.responseStatus,
    asRow(row.responseStatus)?.response,
    row.self_rsvp_status,
  ].map((answer) => (typeof answer === "string" ? answer.toLowerCase() : ""))
  return answers.some((answer) => answer === "declined" || answer === "decline")
}

function isFree(row: Row): boolean {
  return (
    text(row, ["transparency"]).toLowerCase() === "transparent" ||
    text(row, ["showAs"]).toLowerCase() === "free" ||
    text(row, ["free_busy_status"]).toLowerCase() === "free"
  )
}

/** The events of one source's answer the person still expects: neither cancelled nor declined. */
export function parseCalendarEvents(
  sourceId: PersonalDataSourceId,
  rows: readonly Row[]
): CalendarEvent[] {
  return rows.flatMap((row, index) => {
    const title = text(row, ["summary", "subject", "title", "name"])
    if (!title || isDropped(row)) return []
    const start = parseMoment(row.start ?? row.start_time ?? row.startTime)
    const end = parseMoment(row.end ?? row.end_time ?? row.endTime)
    const uid = text(row, ["iCalUID", "iCalUId"])
    return [
      {
        sourceId,
        id: text(row, ["id", "event_id", "eventId"]) || `ev${index}`,
        ...(uid ? { uid } : {}),
        title,
        ...(start ? { start } : {}),
        ...(end ? { end } : {}),
        busy: !isFree(row) && row.isAllDay !== true && start?.day === undefined,
      },
    ]
  })
}

export interface PlannedEvent {
  /** The calendars it is in; the first one names it. */
  sources: PersonalDataSourceId[]
  id: string
  title: string
  /** When it is, on the person's clock. */
  when: string
  startsAt?: number
  /** Other busy events at the same time. */
  overlaps: string[]
}

function dayAndTime(at: number, timeZone: string): { day: string; time: string } {
  const parts = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value])
  )
  return {
    day: `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`,
    time: `${parts.get("hour")}:${parts.get("minute")}`,
  }
}

function describeWhen(event: CalendarEvent, timeZone: string): string {
  if (event.start?.day) return `${event.start.day}, all day`
  if (event.start?.at === undefined) return event.start?.raw ?? ""
  const start = dayAndTime(event.start.at, timeZone)
  if (event.end?.at === undefined) return `${start.day} ${start.time}`
  const end = dayAndTime(event.end.at, timeZone)
  return start.day === end.day
    ? `${start.day} ${start.time}-${end.time}`
    : `${start.day} ${start.time} - ${end.day} ${end.time}`
}

/** One meeting invited to two calendars is one meeting. */
function sameMeetingKey(event: CalendarEvent): string {
  const start = event.start?.at ?? event.start?.day ?? event.start?.raw ?? ""
  const end = event.end?.at ?? event.end?.day ?? ""
  return `${event.title.toLowerCase().replace(/\s+/g, " ")}|${start}|${end}`
}

/**
 * Everything the calendars hold from `now` on, as one agenda: the same meeting
 * once, and each busy event with what it overlaps, whichever calendar that is
 * in. Overlapping events come first, then the soonest.
 */
export function planAgenda(
  events: readonly CalendarEvent[],
  now: number,
  timeZone: string
): PlannedEvent[] {
  const merged: Array<{ event: CalendarEvent; sources: PersonalDataSourceId[]; busy: boolean }> = []
  const known = new Map<string, (typeof merged)[number]>()
  for (const event of events) {
    if (event.end?.at !== undefined && event.end.at <= now) continue
    const keys = [sameMeetingKey(event)]
    if (event.uid) keys.push(`uid:${event.uid}|${event.start?.at ?? event.start?.day ?? ""}`)
    const hit = keys.map((key) => known.get(key)).find(Boolean)
    if (hit) {
      if (!hit.sources.includes(event.sourceId)) hit.sources.push(event.sourceId)
      hit.busy ||= event.busy
      for (const key of keys) known.set(key, hit)
      continue
    }
    const entry = { event, sources: [event.sourceId], busy: event.busy }
    merged.push(entry)
    for (const key of keys) known.set(key, entry)
  }

  const overlaps = new Map<CalendarEvent, CalendarEvent[]>()
  const timed = merged
    .filter(
      ({ event, busy }) => busy && event.start?.at !== undefined && event.end?.at !== undefined
    )
    .map(({ event }) => event)
    .sort((a, b) => a.start!.at! - b.start!.at!)
  timed.forEach((event, index) => {
    for (const later of timed.slice(index + 1)) {
      if (later.start!.at! >= event.end!.at!) break
      overlaps.set(event, [...(overlaps.get(event) ?? []), later])
      overlaps.set(later, [...(overlaps.get(later) ?? []), event])
    }
  })

  return merged
    .map(({ event, sources }) => ({
      sources,
      id: event.id,
      title: event.title,
      when: describeWhen(event, timeZone),
      ...(event.start?.at !== undefined ? { startsAt: event.start.at } : {}),
      overlaps: (overlaps.get(event) ?? []).map(
        (other) => `${other.title} (${describeWhen(other, timeZone)})`
      ),
    }))
    .sort(
      (a, b) =>
        Number(b.overlaps.length > 0) - Number(a.overlaps.length > 0) ||
        (a.startsAt ?? Infinity) - (b.startsAt ?? Infinity)
    )
}

/**
 * When a task due at `due` becomes overdue. A due DATE runs to the end of that
 * day: Google and Lark give the bare day, and Microsoft To Do gives the day's
 * midnight.
 */
export function overdueFrom(due: Moment | undefined): number | undefined {
  if (!due) return undefined
  const midnight = /T00:00(?::00(?:\.0+)?)?(?=\s|$)/.exec(due.raw)
  const day = due.day ?? (midnight ? due.raw.slice(0, 10) : undefined)
  if (!day) return due.at
  const [year, month, date] = day.split("-").map(Number)
  return new Date(year, month - 1, date).getTime() + DAY_MS
}
