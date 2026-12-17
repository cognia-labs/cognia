/**
 * Locale-aware relative timestamp formatting for mobile & companion sync /
 * heartbeat stamps.
 *
 * Uses the `mobile.connectionState.sync.*` i18n keys (`never`, `justNow`,
 * `minutesAgo`, `hoursAgo`, `daysAgo`) so every mobile surface (`/me`, the
 * connection-state dropdown, `/me/sync`, `/pair`) speaks one localized format
 * instead of mixing English `@cognia/time` strings (`"5m ago"`, `"just now"`)
 * into Chinese UI copy.
 */

export type SyncTimeTranslator = (key: string, values?: Record<string, number>) => string

export function formatCompanionRelativeTime(
  timestampMs: number | null,
  tConn: SyncTimeTranslator,
  now = Date.now()
): string {
  if (timestampMs === null) return tConn("sync.never")
  const diff = Math.max(0, now - timestampMs)
  if (diff < 60_000) return tConn("sync.justNow")
  if (diff < 3_600_000) return tConn("sync.minutesAgo", { n: Math.floor(diff / 60_000) })
  if (diff < 86_400_000) return tConn("sync.hoursAgo", { n: Math.floor(diff / 3_600_000) })
  return tConn("sync.daysAgo", { n: Math.floor(diff / 86_400_000) })
}
