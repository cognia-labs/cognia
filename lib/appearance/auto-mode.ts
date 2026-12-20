// Pure logic for the automatic light/dark switcher (Settings → Appearance →
// Auto). Kept free of React/DOM so every branch is unit-testable: the runner
// hook (`lib/appearance/use-auto-mode.ts`) is the only stateful consumer.
//
// `resolveAutoPhase` answers "which phase should be active right now?" for the
// four triggers:
//   - system    → follow the OS `prefers-color-scheme`.
//   - schedule  → switch at user-set local `HH:mm` thresholds.
//   - sunset    → switch at sunrise / sunset for a configured location via
//                 NOAA's sunrise equation, evaluated in UTC Julian Day so the
//                 phase for a given instant + coordinates never depends on the
//                 device timezone or wraps incorrectly across local midnight.
//   - wallpaper → follow the active wallpaper: the caller resolves which
//                 variant suits it and passes it in; `system` without one.

import { DEFAULT_AUTOMODE } from "@cognia/plugin-contract/types/appearance/index"
import type {
  AutoModeLocation,
  AutoModeSettings,
} from "@cognia/plugin-contract/types/appearance/index"

export type AutoPhase = "light" | "dark"

const LOCAL_MANUAL_AT_STORAGE_KEY = "cognia.auto-mode.last-manual-at.v1"
let memoryLastManualAt: number | null = null

/** Read the device-local timestamp of the most recent manual theme switch. */
export function readLocalAutoModeLastManualAt(): number | null {
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage?.getItem(LOCAL_MANUAL_AT_STORAGE_KEY)
      if (raw !== null) {
        const parsed = Number(raw)
        if (Number.isFinite(parsed) && parsed > 0) {
          memoryLastManualAt = parsed
          return parsed
        }
      }
    } catch {
      // Storage unavailable; fall back to in-memory value.
    }
  }
  return memoryLastManualAt
}

/**
 * Record a manual light/dark override on this device only (never written to
 * synced settings, so pausing auto-mode on one device never pauses paired
 * devices).
 */
export function recordLocalAutoModeManualOverride(now: number = Date.now()): void {
  memoryLastManualAt = now
  if (typeof window !== "undefined") {
    try {
      window.localStorage?.setItem(LOCAL_MANUAL_AT_STORAGE_KEY, String(now))
    } catch {
      // Ignore quota / privacy errors; in-memory value still holds for this session.
    }
  }
}

/** Clear any device-local manual snooze (e.g. when re-enabling auto-mode). */
export function clearLocalAutoModeManualOverride(): void {
  memoryLastManualAt = null
  if (typeof window !== "undefined") {
    try {
      window.localStorage?.removeItem(LOCAL_MANUAL_AT_STORAGE_KEY)
    } catch {
      // Ignore.
    }
  }
}

/** Parse a 24h `"HH:mm"` string to minutes since local midnight, or null. */
export function parseHmToMinutes(hm: string | undefined): number | null {
  if (typeof hm !== "string" || !hm) return null
  const match = /^([0-1]?\d|2[0-3]):([0-5]\d)$/.exec(hm.trim())
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

/** Local minutes since midnight for a Date. */
function minutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes()
}

/**
 * True while a recent manual mode change should suppress auto switching.
 * `snoozeMs <= 0` (or no recorded manual change) disables the snooze.
 */
export function isWithinSnooze(autoMode: AutoModeSettings, now: number): boolean {
  if (!autoMode.lastManualAt) return false
  const windowMs = autoMode.snoozeMs ?? DEFAULT_AUTOMODE.snoozeMs ?? 0
  if (windowMs <= 0) return false
  return now - autoMode.lastManualAt < windowMs
}

/**
 * Check whether auto-mode is currently snoozed on this device, combining the
 * device-local manual override stamp with any explicit `autoMode.lastManualAt`.
 */
export function isEffectiveSnooze(autoMode: AutoModeSettings, now: number): boolean {
  const localAt = readLocalAutoModeLastManualAt()
  const effectiveAt = Math.max(localAt ?? 0, autoMode.lastManualAt ?? 0)
  if (!effectiveAt) return false
  return isWithinSnooze({ ...autoMode, lastManualAt: effectiveAt }, now)
}

const DEG = Math.PI / 180

/**
 * Compute sunrise / sunset UTC epoch timestamps (ms) for the solar transit day
 * nearest to `date` at `(latitude, longitude)`. Because solar transit is
 * anchored to `jdNow + lng / 360`, `riseMs < transitMs < setMs` always brackets
 * the local solar day containing `date` with zero device-timezone dependence.
 * Returns null on polar day/night (sun never rises or never sets that day).
 */
export function computeSunTimesEpochMs(
  loc: AutoModeLocation,
  date: Date
): { riseMs: number; setMs: number } | null {
  const { latitude: lat, longitude: lng } = loc
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  const jdNow = date.getTime() / 86_400_000 + 2_440_587.5
  // Nearest solar noon for this longitude (within ±12h of `jdNow`).
  const n = Math.round(jdNow - 2_451_545.0 + 0.0008 + lng / 360)
  // Mean solar time (longitude west positive in the equation).
  const lw = -lng
  const jStar = n + lw / 360
  const M = (((357.5291 + 0.98560028 * jStar) % 360) + 360) % 360
  const Mrad = M * DEG
  const C = 1.9148 * Math.sin(Mrad) + 0.02 * Math.sin(2 * Mrad) + 0.0003 * Math.sin(3 * Mrad)
  const lambda = ((((M + C + 180 + 102.9372) % 360) + 360) % 360) * DEG
  const jTransit = 2_451_545.0 + jStar + 0.0053 * Math.sin(Mrad) - 0.0069 * Math.sin(2 * lambda)
  const sinDecl = Math.sin(lambda) * Math.sin(23.4397 * DEG)
  const cosDecl = Math.cos(Math.asin(sinDecl))
  const cosOmega =
    (Math.sin(-0.833 * DEG) - Math.sin(lat * DEG) * sinDecl) / (Math.cos(lat * DEG) * cosDecl)
  if (!Number.isFinite(cosOmega) || cosOmega > 1 || cosOmega < -1) return null
  const omega = Math.acos(cosOmega) / DEG
  const jRise = jTransit - omega / 360
  const jSet = jTransit + omega / 360
  return {
    riseMs: (jRise - 2_440_587.5) * 86_400_000,
    setMs: (jSet - 2_440_587.5) * 86_400_000,
  }
}

/**
 * Local sunrise / sunset (minutes since local midnight) for a location and
 * date, via the NOAA "sunrise equation". Returns null on polar day/night
 * (the sun stays up or down all day), letting callers fall back to `system`.
 */
export function computeSunTimesMinutes(
  loc: AutoModeLocation,
  date: Date
): { sunriseMin: number; sunsetMin: number } | null {
  const epoch = computeSunTimesEpochMs(loc, date)
  if (!epoch) return null
  return {
    sunriseMin: minutesOfDay(new Date(epoch.riseMs)),
    sunsetMin: minutesOfDay(new Date(epoch.setMs)),
  }
}

export interface ResolveContext {
  now: Date
  systemPrefersDark: boolean
  /**
   * The variant the active wallpaper suits, or null when no wallpaper is up
   * or it has not been measured yet. Resolved by the caller because it needs
   * the analysis cache; this module stays pure.
   */
  wallpaperPhase?: AutoPhase | null
}

/** The phase auto-mode should currently enforce for the given settings. */
export function resolveAutoPhase(autoMode: AutoModeSettings, ctx: ResolveContext): AutoPhase {
  const systemPhase: AutoPhase = ctx.systemPrefersDark ? "dark" : "light"
  switch (autoMode.trigger) {
    case "system":
      return systemPhase
    case "schedule": {
      const lightAt = parseHmToMinutes(autoMode.schedule?.lightAt)
      const darkAt = parseHmToMinutes(autoMode.schedule?.darkAt)
      if (lightAt == null || darkAt == null || lightAt === darkAt) return systemPhase
      const m = minutesOfDay(ctx.now)
      // Light phase spans [lightAt, darkAt); wraps past midnight when lightAt > darkAt.
      const inLight = lightAt < darkAt ? m >= lightAt && m < darkAt : m >= lightAt || m < darkAt
      return inLight ? "light" : "dark"
    }
    case "sunset": {
      if (!autoMode.location) return systemPhase
      const sun = computeSunTimesEpochMs(autoMode.location, ctx.now)
      if (!sun) return systemPhase
      const nowMs = ctx.now.getTime()
      return nowMs >= sun.riseMs && nowMs < sun.setMs ? "light" : "dark"
    }
    case "wallpaper":
      return ctx.wallpaperPhase ?? systemPhase
    default:
      return systemPhase
  }
}
