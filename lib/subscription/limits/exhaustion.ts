/**
 * Whether a quota reading says an account is out of quota right now
 * (ADR-0270 amendment A1, the welcome's quota notice).
 *
 * "Out of quota" is a meter at `exceeded`, the state the Glance quota module
 * (ADR-0225 §5) shows as exhausted. A reading answers for "now" only while it
 * is fresh, carries no error, and the exceeded window has not reset since it
 * was taken. Anything else is "cannot say", which never raises a notice.
 */

import type { ProviderLimits } from "@cognia/plugin-contract/types/subscription/index"

import { LIMITS_QUERY_MIN_INTERVAL_MS } from "./coalesce"

/**
 * A reading older than this no longer says how the account stands. Three
 * automatic query intervals: older means refreshes have been failing or the
 * source stopped answering, not that the user opened a surface between two
 * scheduled queries. The Glance quota module marks such a reading `stale`.
 */
export const LIMITS_READING_STALE_MS = 3 * LIMITS_QUERY_MIN_INTERVAL_MS

export interface LimitsExhaustion {
  /**
   * When the account can be used again: the latest reset among the exceeded
   * windows, since all of them must reopen. `null` when a window does not say.
   */
  resetAt: number | null
}

export function limitsExhaustion(
  reading: Pick<ProviderLimits, "error" | "fetchedAt" | "meters"> | null | undefined,
  now: number
): LimitsExhaustion | null {
  if (!reading || reading.error) return null
  if (now - reading.fetchedAt > LIMITS_READING_STALE_MS) return null
  const exceeded = reading.meters.filter(
    (meter) => meter.status === "exceeded" && !(meter.resetAt != null && meter.resetAt <= now)
  )
  if (exceeded.length === 0) return null
  let resetAt: number | null = 0
  for (const meter of exceeded) {
    if (meter.resetAt == null) {
      resetAt = null
      break
    }
    resetAt = Math.max(resetAt, meter.resetAt)
  }
  return { resetAt }
}
