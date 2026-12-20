"use client"

/**
 * A boot-safe, account-isolated mirror of the lock-screen appearance.
 *
 * THE PROBLEM THIS SOLVES
 *
 * The lock screen renders BEFORE the account database is open. That is not an
 * ordering accident, it is what a lock screen is for: the database is closed
 * and account-scoped, and opening it is the thing the user is about to
 * authorise. So the settings row that holds the appearance config is, at
 * exactly the moment the lock screen needs it, unreadable.
 *
 * So the appearance — together with the minimal descriptor(s) of any custom,
 * uploaded, or plugin wallpaper referenced by `activeWallpaperId` or
 * `pinnedWallpaperId` — is MIRRORED into `localStorage` under an
 * account-prefixed key (`cognia-account-<localAccountId>:lock-screen-appearance`)
 * whenever it changes inside the unlocked app, and the lock screen reads the
 * mirror for whichever account is currently selected. Because the key uses the
 * `cognia-account-<id>:` prefix, account deletion purges it automatically and
 * accounts on the same browser never see each other's greeting or backdrop.
 */

import {
  DEFAULT_LOCK_SCREEN,
  isLockScreenBackdrop,
  type LockScreenSettings,
} from "@cognia/plugin-contract/types/appearance/lock-screen"
import type { Wallpaper } from "@cognia/plugin-contract/types/appearance/index"
import type { AppTheme } from "@cognia/agent-config-types"

const LEGACY_STORAGE_KEY = "cognia.lock-screen.appearance.v1"

function accountLockScreenKey(localAccountId: string): string {
  return `cognia-account-${localAccountId}:lock-screen-appearance`
}

/** Only the non-secret mode is cached; the account database stays locked. */
export function readAccountTheme(localAccountId: string | null): AppTheme | null {
  if (!localAccountId || typeof window === "undefined") return null
  try {
    const value = window.localStorage.getItem(`cognia-account-${localAccountId}:theme`)
    return value === "light" || value === "dark" || value === "system" ? value : null
  } catch {
    return null
  }
}

export function writeAccountTheme(localAccountId: string, theme: AppTheme): void {
  if (!localAccountId || typeof window === "undefined") return
  try {
    // The existing account-data purge removes this account-prefixed key.
    window.localStorage.setItem(`cognia-account-${localAccountId}:theme`, theme)
  } catch {
    // A disabled/full cache must not prevent opening the account.
  }
}

export interface MirroredLockScreenPreferences {
  settings: LockScreenSettings
  /** The wallpaper the app was showing, for the `wallpaper` backdrop. */
  activeWallpaperId: string | null
  /**
   * Non-builtin wallpaper descriptors (custom gradients, uploaded images,
   * plugin wallpapers) needed to render `activeWallpaperId` or
   * `settings.pinnedWallpaperId` while the account database is locked.
   */
  wallpapers?: Wallpaper[]
}

export const DEFAULT_MIRRORED_PREFERENCES: MirroredLockScreenPreferences = {
  settings: DEFAULT_LOCK_SCREEN,
  activeWallpaperId: null,
  wallpapers: [],
}

function isValidMirroredWallpaper(entry: unknown): entry is Wallpaper {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false
  const w = entry as Partial<Wallpaper>
  return (
    typeof w.id === "string" &&
    w.id.length > 0 &&
    typeof w.name === "string" &&
    (w.kind === "image" || w.kind === "gradient" || w.kind === "color") &&
    typeof w.source === "object" &&
    w.source !== null
  )
}

/**
 * Read the mirror for `localAccountId`.
 *
 * Never throws and never falls back across accounts: an account with no saved
 * mirror (or `null` account id) always gets `DEFAULT_MIRRORED_PREFERENCES`.
 */
export function readLockScreenPreferences(
  localAccountId: string | null
): MirroredLockScreenPreferences {
  if (!localAccountId || typeof window === "undefined") return DEFAULT_MIRRORED_PREFERENCES
  let raw: string | null
  try {
    raw = window.localStorage?.getItem(accountLockScreenKey(localAccountId)) ?? null
  } catch {
    return DEFAULT_MIRRORED_PREFERENCES
  }
  if (!raw) return DEFAULT_MIRRORED_PREFERENCES

  try {
    const parsed = JSON.parse(raw) as Partial<MirroredLockScreenPreferences>
    const settings = { ...DEFAULT_LOCK_SCREEN, ...(parsed.settings ?? {}) }
    if (!isLockScreenBackdrop(settings.backdrop)) settings.backdrop = DEFAULT_LOCK_SCREEN.backdrop
    const wallpapers = Array.isArray(parsed.wallpapers)
      ? parsed.wallpapers.filter(isValidMirroredWallpaper)
      : []
    return {
      settings,
      activeWallpaperId:
        typeof parsed.activeWallpaperId === "string" ? parsed.activeWallpaperId : null,
      wallpapers,
    }
  } catch {
    return DEFAULT_MIRRORED_PREFERENCES
  }
}

/** Write the account-scoped mirror. Silently gives up where storage is unavailable. */
export function writeLockScreenPreferences(
  localAccountId: string | null,
  value: MirroredLockScreenPreferences
): void {
  if (!localAccountId || typeof window === "undefined") return
  try {
    window.localStorage?.setItem(accountLockScreenKey(localAccountId), JSON.stringify(value))
    // Clean up any pre-isolation origin-wide mirror left by an older build.
    window.localStorage?.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // A full or disabled quota costs the customisation, not the lock screen.
  }
}

/** Drop the mirror for an account (and clean any legacy unscoped key). */
export function clearLockScreenPreferences(localAccountId?: string | null): void {
  if (typeof window === "undefined") return
  try {
    if (localAccountId) {
      window.localStorage?.removeItem(accountLockScreenKey(localAccountId))
    }
    window.localStorage?.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // Nothing to do, and nothing that depends on it succeeding.
  }
}
