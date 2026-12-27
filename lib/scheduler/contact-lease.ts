/**
 * Pausing a moved task while its Host is out of contact (ADR-0275).
 *
 * A task moved to a paired Host keeps running there when the device it came
 * from goes away. That is the point of moving it, and also why taking it back
 * while the Host is unreachable can leave it running twice. A task that sends
 * or writes something outside can be told to stop instead: the Host's copy
 * holds a lease the device renews, and starts nothing once it runs out.
 *
 * Only an explicit renewal extends it. Ordinary contact must not, because a
 * device that has taken the task back still talks to the Host.
 */

import type { ScheduledTaskContactLease } from "@/types/scheduler"

/** The terminal reason a refused start records. */
export const CONTACT_LOST_TERMINAL_REASON = "contact-lost"

const HOUR_MS = 60 * 60_000
/** How long out of contact is allowed, as offered to the user. */
export const CONTACT_WINDOWS_MS = [HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS, 72 * HOUR_MS] as const

/** What the Host accepts. The floor leaves room for several missed renewals. */
export const MIN_CONTACT_WINDOW_MS = 30 * 60_000
export const MAX_CONTACT_WINDOW_MS = 30 * 24 * HOUR_MS

/** A renewal stamped this far ahead means the clock was set back since. */
const CLOCK_TOLERANCE_MS = 60_000

export function isContactWindow(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_CONTACT_WINDOW_MS &&
    value <= MAX_CONTACT_WINDOW_MS
  )
}

export function isLeaseStamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** Whether the lease has run out. No lease never does. */
export function contactLeaseLapsed(
  lease: ScheduledTaskContactLease | undefined,
  now: number
): boolean {
  if (!lease || lease.windowMs === null) return false
  const age = now - lease.renewedAt
  return age > lease.windowMs || age < -CLOCK_TOLERANCE_MS
}

/** A stored lease, or nothing. A damaged one reads as lapsed, not as absent. */
export function parseStoredContactLease(
  serialized: string | undefined
): ScheduledTaskContactLease | undefined {
  if (!serialized) return undefined
  try {
    const raw = JSON.parse(serialized) as Partial<ScheduledTaskContactLease>
    if (
      (raw.windowMs === null || isContactWindow(raw.windowMs)) &&
      typeof raw.renewedAt === "number" &&
      Number.isFinite(raw.renewedAt)
    ) {
      return {
        windowMs: raw.windowMs,
        renewedAt: raw.renewedAt,
        ...(isLeaseStamp(raw.sentAt) ? { sentAt: raw.sentAt } : {}),
      }
    }
  } catch {
    // Falls through to the lapsed lease.
  }
  return { windowMs: MIN_CONTACT_WINDOW_MS, renewedAt: 0 }
}
