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

/**
 * One spelling of a meeting's UID. Exchange keeps a UID it was sent inside its
 * own hex id, after `vCal-Uid`, and writes the date of one occurrence into the
 * ids it makes itself; every other calendar shows both without that.
 */
function meetingUid(uid: string): string {
  if (!/^040000008200E00074C5B7101A82E008[0-9A-F]+$/i.test(uid)) return uid
  const foreign = /7643616C2D55696401000000((?:[0-9A-F]{2})+?)(?:00)?$/i.exec(uid)
  if (foreign)
    return foreign[1].replace(/../g, (byte) => String.fromCharCode(Number.parseInt(byte, 16)))
  return `${uid.slice(0, 32)}00000000${uid.slice(40)}`.toUpperCase()
}

/** Whether a row is an event at all: every calendar says when one starts. */
export function isEventRow(row: Row): boolean {
  return parseMoment(row.start ?? row.start_time ?? row.startTime) !== undefined
}

/** The events of one source's answer the person still expects: neither cancelled nor declined. */
export function parseCalendarEvents(
  sourceId: PersonalDataSourceId,
  rows: readonly Row[]
): CalendarEvent[] {
  return rows.flatMap((row, index) => {
    if (!isEventRow(row) || isDropped(row)) return []
    // A calendar leaves the title out of an event it does not show in full.
    const title = text(row, ["summary", "subject", "title", "name"]) || "Untitled event"
    const start = parseMoment(row.start ?? row.start_time ?? row.startTime)
    const end = parseMoment(row.end ?? row.end_time ?? row.endTime)
    const uid = meetingUid(text(row, ["iCalUID", "iCalUId"]))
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

interface MergedEvent {
  event: CalendarEvent
  uid?: string
  sources: PersonalDataSourceId[]
  busy: boolean
}

const startOf = (event: CalendarEvent) =>
  event.start?.at ?? event.start?.day ?? event.start?.raw ?? ""
const titleOf = (event: CalendarEvent) => event.title.toLowerCase().replace(/\s+/g, " ")

/**
 * Whether an event is the meeting another calendar already gave. Its UID says
 * so, for one occurrence. A calendar that gives none is matched by title and
 * time, though never with another event of the same calendar: two meetings may
 * share both, and then they do conflict.
 */
function sameMeeting(known: MergedEvent, event: CalendarEvent): boolean {
  if (startOf(known.event) !== startOf(event)) return false
  if (known.uid && event.uid) return known.uid === event.uid
  if (known.sources.includes(event.sourceId))
    return known.event.sourceId === event.sourceId && known.event.id === event.id
  const end = ({ end }: CalendarEvent) => end?.at ?? end?.day ?? ""
  return titleOf(known.event) === titleOf(event) && end(known.event) === end(event)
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
  const merged: MergedEvent[] = []
  for (const event of events) {
    if (event.end?.at !== undefined && event.end.at <= now) continue
    const hit = merged.find((known) => sameMeeting(known, event))
    if (hit) {
      if (!hit.sources.includes(event.sourceId)) hit.sources.push(event.sourceId)
      hit.uid ??= event.uid
      hit.busy ||= event.busy
      continue
    }
    merged.push({
      event,
      ...(event.uid ? { uid: event.uid } : {}),
      sources: [event.sourceId],
      busy: event.busy,
    })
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
 * day on the person's clock, however long the day is: Google and Lark give the
 * bare day, and Microsoft To Do gives the day's midnight.
 */
export function overdueFrom(due: Moment | undefined, timeZone: string): number | undefined {
  if (!due) return undefined
  const midnight = /T00:00(?::00(?:\.0+)?)?(?=\s|$)/.exec(due.raw)
  const day = due.day ?? (midnight ? due.raw.slice(0, 10) : undefined)
  if (!day) return due.at
  const [year, month, date] = day.split("-").map(Number)
  return (
    instantInZone(Date.UTC(year, month - 1, date + 1), timeZone) ??
    new Date(year, month - 1, date + 1).getTime()
  )
}
