// The pet's good morning and good evening: which one is due, and what of the
// day it may mention. The day comes from the scheduled tasks, the only agenda
// this app keeps.

import { localDayKey } from "./ledger"
import type { PetGreetingSlot } from "@cognia/plugin-contract/types/pet/index"

const DAY_MS = 24 * 60 * 60_000
/** More than this is a list, not a greeting. */
const AGENDA_LINES = 8

/** The part of the day a greeting belongs to, or null outside both. */
export function greetingSlotAt(now: number): PetGreetingSlot | null {
  const hour = new Date(now).getHours()
  if (hour >= 5 && hour < 11) return "morning"
  if (hour >= 17 && hour < 23) return "evening"
  return null
}

/** The little of a scheduled task a greeting reads. */
export interface PetAgendaTask {
  name: string
  /** Epoch ms, or null when nothing is planned. */
  nextRunAt: number | null
  lastRunAt: number | null
}

function clock(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

/**
 * What the greeting may bring up, one line each: in the morning what is still
 * to come today, in the evening what ran today and what is planned tomorrow.
 * Empty when there is nothing, and the pet then only greets.
 */
export function greetingAgenda(
  slot: PetGreetingSlot,
  tasks: readonly PetAgendaTask[],
  now: number
): string {
  const today = localDayKey(now)
  const tomorrow = localDayKey(now + DAY_MS)
  const planned = (day: string) =>
    tasks
      .filter((task) => task.nextRunAt !== null && task.nextRunAt >= now)
      .filter((task) => localDayKey(task.nextRunAt!) === day)
      .sort((a, b) => a.nextRunAt! - b.nextRunAt!)
      .map((task) => `${clock(task.nextRunAt!)} ${task.name}`)
  const lines =
    slot === "morning"
      ? planned(today).map((line) => `Today ${line}`)
      : [
          ...tasks
            .filter((task) => task.lastRunAt !== null && localDayKey(task.lastRunAt) === today)
            .map((task) => `Ran today: ${task.name}`),
          ...planned(tomorrow).map((line) => `Tomorrow ${line}`),
        ]
  return lines.slice(0, AGENDA_LINES).join("\n")
}
