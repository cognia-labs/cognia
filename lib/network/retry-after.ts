/**
 * The `Retry-After` response header (RFC 9110 §10.2.3).
 *
 * Pure: nothing here imports the app, so the standalone share viewer can
 * bundle it, and callers pass `now` instead of faking timers.
 */

/** Largest `Retry-After` we honor before treating the server as hostile. */
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000

/**
 * Parse a `Retry-After` header. Accepts both the delta-seconds and the
 * HTTP-date forms. Returns undefined for anything unparseable rather than
 * guessing, and clamps hostile values to `MAX_RETRY_AFTER_MS`.
 */
export function parseRetryAfter(
  header: string | null | undefined,
  now: number
): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (!trimmed) return undefined
  if (/^\d+$/.test(trimmed)) {
    return clampRetryAfterMs(Number(trimmed) * 1000)
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed)) return undefined
  return clampRetryAfterMs(Math.max(0, parsed - now))
}

export function clampRetryAfterMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined
  return Math.min(MAX_RETRY_AFTER_MS, Math.round(value))
}
