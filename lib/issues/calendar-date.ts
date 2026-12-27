/**
 * Calendar dates: a project's start and target, a cycle's start and end.
 *
 * Such a date is a day, not a moment, and is stored as that day's UTC midnight,
 * which is also what GitHub's milestones and iterations sync in. Reading one in
 * the viewer's zone would show the day before to everyone west of Greenwich, so
 * every surface reads and writes it through here.
 */

/** The stored form of the day `date` falls on for the person who picked it. */
export function calendarDateOf(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
}

/** The same day as a local `Date`, which is what a calendar control selects by. */
export function calendarDateToLocal(value: number): Date {
  const date = new Date(value)
  return new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

/** `YYYY-MM-DD`, the value of an `<input type="date">`; empty for no date. */
export function calendarDateToInput(value: number | null | undefined): string {
  return value == null ? "" : new Date(value).toISOString().slice(0, 10)
}

/** `null` for an empty or half-typed value. */
export function calendarDateFromInput(value: string): number | null {
  const parsed = value ? Date.parse(`${value}T00:00:00.000Z`) : NaN
  return Number.isNaN(parsed) ? null : parsed
}

export function formatCalendarDate(
  value: number,
  options: Intl.DateTimeFormatOptions = { dateStyle: "medium" },
  locale?: string
): string {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(value)
}
