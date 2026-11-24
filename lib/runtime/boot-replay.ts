/**
 * The boot replay gate (ADR-0260 §4): every entry that would run work left
 * over from an earlier run waits here first. The recovery module publishes
 * `recovery.boot` from the startup policy; this file only reads it, so the
 * owners of the replays (kernel and modules alike) import nothing above the
 * foundation.
 *
 * No gate published in this realm means there is no startup policy here (web,
 * mobile, a Brain that has no decision source yet), and replays run. The
 * desktop's recovery gate publishes before it mounts the app, so no entry
 * there runs ahead of it.
 */

import type { BootReplayEntry } from "@/types/recovery/events"

import { publishTopic, readTopic, subscribeTopic } from "./topics"

/** Every entry, in the order a start reaches them. The enumeration test walks it. */
export const BOOT_REPLAY_ENTRIES = [
  "workflow-resume",
  "connector-inbound",
  "bot-stale-delivery",
  "bot-first-flush",
  "scheduler-pending-start",
  "scheduler-catch-up",
  "work-submission-outbox",
  "squad-recovery",
  "background-task-resume",
] as const satisfies readonly BootReplayEntry[]

// Every entry the type names is listed above.
type Unlisted = Exclude<BootReplayEntry, (typeof BOOT_REPLAY_ENTRIES)[number]>
const everyEntryListed: [Unlisted] extends [never] ? true : Unlisted = true
void everyEntryListed

/** Whether boot replays may run now. */
export function bootReplayAllowed(): boolean {
  const gate = readTopic("recovery.boot")
  return !gate || gate.allowed
}

/**
 * When this realm started: the process, or a window's latest load. Work
 * accepted before it is left over from an earlier run.
 */
const realmStartedAt = performance.timeOrigin

/**
 * Whether a live drain must leave this item for its boot replay entry: it was
 * accepted before this realm started and boot replays are held. A drain that
 * serves new work as well as left-over work (an automation pump, a delivery
 * runner) filters with this, so new work keeps flowing while held.
 */
export function heldAsLeftOver(acceptedAt: number): boolean {
  return acceptedAt < realmStartedAt && !bootReplayAllowed()
}

function setHeld(entry: BootReplayEntry, count: number) {
  const { [entry]: _previous, ...rest } = readTopic("recovery.bootReplayHolds") ?? {}
  void _previous
  publishTopic("recovery.bootReplayHolds", count > 0 ? { ...rest, [entry]: count } : rest)
}

/**
 * Update how much an entry holds while it waits, for an entry whose held set
 * grows as the start reaches it (a scheduler holding each overdue task as it
 * comes due). Ignored once the gate is open.
 */
export function reportHeldBootReplays(entry: BootReplayEntry, count: number): void {
  if (!bootReplayAllowed()) setHeld(entry, count)
}

/**
 * Resolve once boot replays may run. While they are held, `countHeld` (when
 * given) says how many items this entry holds; the count is published on
 * `recovery.bootReplayHolds` for the entry's page and cleared when the gate
 * opens. A count that cannot be read is not reported; the entry still waits.
 */
export async function whenBootReplayAllowed(
  entry: BootReplayEntry,
  countHeld?: () => number | Promise<number>
): Promise<void> {
  if (bootReplayAllowed()) return
  // Subscribe before anything awaits, so an opening in between is heard.
  let off = () => {}
  const opened = new Promise<void>((resolve) => {
    off = subscribeTopic("recovery.boot", (gate) => {
      if (!gate || gate.allowed) resolve()
    })
  })
  try {
    if (countHeld) {
      try {
        const count = await countHeld()
        if (!bootReplayAllowed()) setHeld(entry, count)
      } catch {
        // Unknown count: hold without reporting one.
      }
    }
    if (!bootReplayAllowed()) await opened
  } finally {
    off()
    setHeld(entry, 0)
  }
}
