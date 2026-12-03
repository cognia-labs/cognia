/**
 * Read a one-off `runAt` as the instant the user meant.
 *
 * A date-time without a UTC offset is a wall-clock time, and `new Date()` reads
 * it in the HOST's zone. On a Host that runs in UTC (a headless server) a
 * Shanghai "09:00" then ran eight hours late. So a time with an offset is taken
 * as given, a time without one is read in the trigger's IANA zone, and a time
 * with neither is refused rather than guessed. A wall time the zone skips (the
 * spring-forward gap) or repeats (the fall-back hour) is refused too: only an
 * explicit offset says which instant was meant.
 */

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i

const DAY_MS = 86_400_000

export type RunAtResult = { ok: true; runAt: Date } | { ok: false; error: string }

const wallClockFormats = new Map<string, Intl.DateTimeFormat>()

/** `instant`'s wall-clock reading in `timeZone`, as if that reading were UTC, in ms. */
function wallClockMs(instant: number, timeZone: string): number {
  let format = wallClockFormats.get(timeZone)
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
    wallClockFormats.set(timeZone, format)
  }
  const part = Object.fromEntries(
    format.formatToParts(new Date(instant)).map((entry) => [entry.type, entry.value])
  )
  return (
    Date.UTC(
      Number(part.year),
      Number(part.month) - 1,
      Number(part.day),
      // Some engines still write midnight as "24" under h23.
      Number(part.hour) % 24,
      Number(part.minute),
      Number(part.second)
    ) +
    (((instant % 1000) + 1000) % 1000)
  )
}

/**
 * Every instant whose wall clock in `timeZone` reads `wallMs`: none in a
 * gap, two in an overlap, one otherwise. The zone's offsets a day either side
 * cover any single transition near the time.
 */
function instantsAtWallTime(wallMs: number, timeZone: string): number[] {
  const offsets = new Set(
    [wallMs - DAY_MS, wallMs, wallMs + DAY_MS].map((probe) => wallClockMs(probe, timeZone) - probe)
  )
  const instants = new Set<number>()
  for (const offset of offsets) {
    const candidate = wallMs - offset
    if (wallClockMs(candidate, timeZone) === wallMs) instants.add(candidate)
  }
  return [...instants].sort((left, right) => left - right)
}

export function resolveRunAt(runAt: string, timeZone: string | undefined): RunAtResult {
  const match = ISO_DATE_TIME.exec(runAt.trim())
  if (!match) {
    return {
      ok: false,
      error: `trigger.runAt is not an ISO date-time such as 2026-12-03T09:00:00+08:00: ${runAt}`,
    }
  }
  const [, year, month, day, hour, minute, second = "0", fraction = "", offset] = match
  const millisecond = Number(fraction.slice(0, 3).padEnd(3, "0"))
  const wallMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    millisecond
  )
  const wall = new Date(wallMs)
  // `Date.UTC` rolls 2026-02-30 over to March; a time the calendar does not
  // have is a typo, not a request.
  if (
    wall.getUTCFullYear() !== Number(year) ||
    wall.getUTCMonth() !== Number(month) - 1 ||
    wall.getUTCDate() !== Number(day) ||
    wall.getUTCHours() !== Number(hour) ||
    wall.getUTCMinutes() !== Number(minute) ||
    wall.getUTCSeconds() !== Number(second)
  ) {
    return { ok: false, error: `trigger.runAt is not a real date and time: ${runAt}` }
  }

  if (offset) {
    if (/^z$/i.test(offset)) return { ok: true, runAt: wall }
    const sign = offset.startsWith("-") ? -1 : 1
    const digits = offset.slice(1).replace(":", "")
    const hours = Number(digits.slice(0, 2))
    const minutes = Number(digits.slice(2, 4))
    if (hours > 23 || minutes > 59) {
      return { ok: false, error: `trigger.runAt has an invalid UTC offset: ${runAt}` }
    }
    return { ok: true, runAt: new Date(wallMs - sign * (hours * 60 + minutes) * 60_000) }
  }

  if (!timeZone) {
    return {
      ok: false,
      error:
        `trigger.runAt has no UTC offset, so it could mean any time zone: ${runAt}. ` +
        "Add the offset (e.g. +08:00) or give trigger.timezone.",
    }
  }
  const instants = instantsAtWallTime(wallMs, timeZone)
  if (instants.length === 0) {
    return {
      ok: false,
      error:
        `trigger.runAt ${runAt} does not exist in ${timeZone}: the clocks skip it for daylight ` +
        "saving time. Pick another time, or give an explicit UTC offset.",
    }
  }
  if (instants.length > 1) {
    return {
      ok: false,
      error:
        `trigger.runAt ${runAt} happens twice in ${timeZone}, when daylight saving time ends. ` +
        "Give an explicit UTC offset to say which one.",
    }
  }
  return { ok: true, runAt: new Date(instants[0]!) }
}
