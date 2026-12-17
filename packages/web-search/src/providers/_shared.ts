/**
 * Shared helpers for the 12 active search provider adapters.
 *
 * Centralizes bounded HTTP error conversion (`ProviderHttpError`), max-result
 * clamping, monotonic non-negative rank scoring, and recency window mapping so
 * adapters cannot drift in error shapes, bounds, or date math.
 */

import type { SearchRecency } from "../types"
import { ProviderHttpError, readErrorDetail } from "../proxy-search-fetch"

/**
 * Assert `response.ok`; otherwise read a bounded 300-char single-line error
 * detail and throw a structured {@link ProviderHttpError} carrying the HTTP
 * status and optional vendor code.
 */
export async function assertProviderOk(vendor: string, response: Response): Promise<void> {
  if (response.ok) return
  const { detail, code } = await readErrorDetail(response)
  throw new ProviderHttpError(vendor, response.status, detail, code)
}

/**
 * Clamp `maxResults` to `[1, max]`, falling back to `fallback` when omitted or
 * non-finite. Prevents `0`/negative values and provider 422 errors (e.g., Brave
 * `count > 20`).
 */
export function clampMaxResults(value: number | undefined, fallback: number, max: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(1, raw))
}

/**
 * Convert a rank (`position` 1-based by default, or `index` 0-based) into a
 * monotonic, finite score in `[0.05, 1]`. Guards against missing/NaN positions
 * and prevents negative scores past position 21.
 */
export function rankScore(
  rank: number | undefined,
  fallbackIndex: number,
  oneBased = true
): number {
  const idx =
    typeof rank === "number" && Number.isFinite(rank)
      ? Math.max(0, oneBased ? rank - 1 : rank)
      : Math.max(0, fallbackIndex)
  return Math.max(0.05, Number((1 - idx * 0.05).toFixed(4)))
}

const RECENCY_DAYS: Partial<Record<SearchRecency, number>> = {
  day: 1,
  week: 7,
  month: 31,
  year: 366,
}

const GOOGLE_TBS: Partial<Record<SearchRecency, string>> = {
  day: "qdr:d",
  week: "qdr:w",
  month: "qdr:m",
  year: "qdr:y",
}

/** Map canonical recency onto day span (`undefined` for `any` / omitted). */
export function recencyToDays(recency: SearchRecency | undefined): number | undefined {
  return recency ? RECENCY_DAYS[recency] : undefined
}

/** Map canonical recency onto Google-family `tbs` parameter (`qdr:d|w|m|y`). */
export function recencyToGoogleTbs(recency: SearchRecency | undefined): string | undefined {
  return recency ? GOOGLE_TBS[recency] : undefined
}

/** ISO-8601 timestamp at the start of the recency window (`undefined` for `any`). */
export function recencyStartIso(
  recency: SearchRecency | undefined,
  now: number = Date.now()
): string | undefined {
  const days = recencyToDays(recency)
  if (!days) return undefined
  return new Date(now - days * 86_400_000).toISOString()
}

/** YYYY-MM-DD date at the start of the recency window (`undefined` for `any`). */
export function recencyStartDate(
  recency: SearchRecency | undefined,
  now: number = Date.now()
): string | undefined {
  return recencyStartIso(recency, now)?.slice(0, 10)
}
