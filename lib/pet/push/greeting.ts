// The pet's good morning and good evening: which one is due, and what of the
// day it may mention: the scheduled tasks and the work that waits on the
// person, the only agenda this app keeps.

import { localDayKey } from "./ledger"
import type { PetGreetingSlot } from "@cognia/plugin-contract/types/pet/index"

/** More than this is a list, not a greeting. */
const AGENDA_LINES = 8
/** Of those, kept for what waits on the person, or for tomorrow. */
const RESERVED_LINES = 3

/** The part of the day a greeting belongs to, or null outside both. */
export function greetingSlotAt(now: number): PetGreetingSlot | null {
  const hour = new Date(now).getHours()
  if (hour >= 5 && hour < 11) return "morning"
  if (hour >= 17 && hour < 23) return "evening"
  return null
}

export interface PetAgenda {
  /** The next run of each scheduled task. */
  planned: readonly { name: string; at: number }[]
  /** Today's runs that ended, oldest first. */
  ran: readonly { name: string; at: number; ok: boolean }[]
  /** What needs the person, by name, longest waiting first. */
  waiting: readonly string[]
}

function clock(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

/** Local midnight `days` after the one before `now`; a day is not always 24 hours. */
function dayStart(now: number, days: number): number {
  const date = new Date(now)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime()
}

/**
 * What the greeting may bring up, one line each: in the morning what is still
 * to come today and what waits on the person, in the evening what was done or
 * failed today and what is planned tomorrow. Empty when there is nothing, and
 * the pet then only greets.
 */
export function greetingAgenda(slot: PetGreetingSlot, agenda: PetAgenda, now: number): string {
  const planned = (from: number, to: number) =>
    agenda.planned
      .filter((task) => task.at >= from && task.at < to)
      .sort((a, b) => a.at - b.at)
      .map((task) => `${clock(task.at)} ${task.name}`)
  if (slot === "morning") {
    const waiting = agenda.waiting.slice(0, RESERVED_LINES).map((name) => `Waits on them: ${name}`)
    return [
      ...planned(now, dayStart(now, 1))
        .slice(0, AGENDA_LINES - waiting.length)
        .map((line) => `Today ${line}`),
      ...waiting,
    ].join("\n")
  }
  const today = localDayKey(now)
  // A task that ran several times is one line, and says how it last went.
  const outcomes = new Map<string, boolean>()
  for (const run of agenda.ran) {
    if (localDayKey(run.at) !== today) continue
    outcomes.delete(run.name)
    outcomes.set(run.name, run.ok)
  }
  const tomorrow = planned(dayStart(now, 1), dayStart(now, 2)).slice(0, RESERVED_LINES)
  return [
    ...[...outcomes]
      .sort(([, a], [, b]) => Number(a) - Number(b))
      .slice(0, AGENDA_LINES - tomorrow.length)
      .map(([name, ok]) => `${ok ? "Done today" : "Failed today"}: ${name}`),
    ...tomorrow.map((line) => `Tomorrow ${line}`),
  ].join("\n")
}
