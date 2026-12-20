// Care pause math (ADR-0058), pure. While a pause window covers a span of
// time, the pet's care stands still: needs do not decay, the unwell timer does
// not run, and the calendar days the window touches never break the daily
// streak. Every reader subtracts the paused part of the span it settles, so
// the desktop, its paired mirror and the tray all agree without a timer.

import type { PetCarePauseWindow, PetProfileHostFields } from "@/types/pet/host-profile"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"

/** Longest pause a person can set in one go. */
export const MAX_CARE_PAUSE_MS = 90 * 24 * 3_600_000
/** Windows kept after pruning; older ones can no longer affect a reader. */
export const MAX_CARE_PAUSE_WINDOWS = 8

interface Span {
  from: number
  until: number
}

function toSpans(pauses: readonly PetCarePauseWindow[] | undefined): Span[] {
  if (!pauses || pauses.length === 0) return []
  const spans: Span[] = []
  for (const pause of pauses) {
    const from = Date.parse(pause.from)
    const until = Date.parse(pause.until)
    if (Number.isFinite(from) && Number.isFinite(until) && until > from) spans.push({ from, until })
  }
  spans.sort((a, b) => a.from - b.from)
  // Merge overlaps so a doubly-covered moment is never subtracted twice.
  const merged: Span[] = []
  for (const span of spans) {
    const last = merged.at(-1)
    if (last && span.from <= last.until) last.until = Math.max(last.until, span.until)
    else merged.push({ ...span })
  }
  return merged
}

/** The pause windows recorded on a profile row (host-side field, absent = none). */
export function carePausesOf(profile: PetProfile | undefined | null): PetCarePauseWindow[] {
  return (profile as (PetProfile & PetProfileHostFields) | undefined | null)?.carePauses ?? []
}

/** Milliseconds of `[from, to)` that some pause window covers. */
export function pausedOverlapMs(
  from: number,
  to: number,
  pauses: readonly PetCarePauseWindow[] | undefined
): number {
  if (!(to > from)) return 0
  let paused = 0
  for (const span of toSpans(pauses)) {
    const start = Math.max(from, span.from)
    const end = Math.min(to, span.until)
    if (end > start) paused += end - start
  }
  return paused
}

/** Every moment a window starts or ends: where "is care paused" can change. */
export function carePauseEdges(pauses: readonly PetCarePauseWindow[] | undefined): number[] {
  return toSpans(pauses).flatMap((span) => [span.from, span.until])
}

/** The window covering `now`, if care is paused right now. */
export function activeCarePause(
  pauses: readonly PetCarePauseWindow[] | undefined,
  now: number
): PetCarePauseWindow | null {
  for (const span of toSpans(pauses)) {
    if (span.from <= now && now < span.until) {
      return { from: new Date(span.from).toISOString(), until: new Date(span.until).toISOString() }
    }
  }
  return null
}

/** True when some pause window touches the local calendar day starting at `dayStart`. */
function dayTouched(dayStart: number, spans: readonly Span[]): boolean {
  const next = new Date(dayStart)
  next.setDate(next.getDate() + 1)
  const dayEnd = next.getTime()
  return spans.some((span) => span.from < dayEnd && span.until > dayStart)
}

/**
 * True when every local calendar day strictly between `lastDayKey`
 * (YYYY-MM-DD) and the day of `now` is touched by a pause window, so a streak
 * whose last counted day is `lastDayKey` survives the gap. A gap longer than
 * the longest pause plus a day can never be covered and answers false at once.
 */
export function streakGapExcused(
  lastDayKey: string,
  now: number,
  pauses: readonly PetCarePauseWindow[] | undefined
): boolean {
  const spans = toSpans(pauses)
  if (spans.length === 0) return false
  const cursor = new Date(`${lastDayKey}T00:00:00`)
  if (!Number.isFinite(cursor.getTime())) return false
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const maxGapDays = Math.ceil(MAX_CARE_PAUSE_MS / 86_400_000) * MAX_CARE_PAUSE_WINDOWS + 2
  let checked = 0
  for (;;) {
    cursor.setDate(cursor.getDate() + 1)
    if (cursor.getTime() >= today.getTime()) return true
    if (++checked > maxGapDays || !dayTouched(cursor.getTime(), spans)) return false
  }
}

/**
 * The windows a profile keeps after a pause write at `now`: those that can
 * still affect a reader. A window ending at or before `keepAfter` (the oldest
 * moment any reader settles from) is dropped; at most `MAX_CARE_PAUSE_WINDOWS`
 * of the newest survive.
 */
export function pruneCarePauses(
  pauses: readonly PetCarePauseWindow[] | undefined,
  keepAfter: number
): PetCarePauseWindow[] {
  return toSpans(pauses)
    .filter((span) => span.until > keepAfter)
    .slice(-MAX_CARE_PAUSE_WINDOWS)
    .map((span) => ({
      from: new Date(span.from).toISOString(),
      until: new Date(span.until).toISOString(),
    }))
}
