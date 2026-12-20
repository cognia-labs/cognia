"use client"

/**
 * The daily-wallpaper scheduler.
 *
 * Called from `BackgroundApplier`, alongside `useWallpaperRotation`.
 * Every in-flight fetch is tagged with a monotonic generation (`fetchEpoch`),
 * the initiating account id, and provider id. If the user disables daily
 * wallpapers, switches providers, disables auto-apply, turns off backgrounds,
 * or locks/switches accounts while a request is in flight, stale responses are
 * discarded (and any newly persisted blob cleaned up) rather than overwriting
 * newer user choices.
 */

import { useCallback, useEffect, useRef } from "react"
import { useLocale } from "next-intl"

import { useSettingsStore } from "@/stores/settings"
import { useAccountStore } from "@/stores/account/account-store"
import { deleteImage } from "@/lib/appearance/wallpaper-storage"
import {
  fetchDailyWallpaper,
  selectExpiredDailyWallpapers,
} from "@/lib/appearance/daily-wallpaper/fetch-daily-wallpaper"
import { isLikelyMeteredConnection, isOnline } from "@/lib/appearance/daily-wallpaper/network-cost"
import type { Wallpaper } from "@cognia/plugin-contract/types/appearance/index"
import {
  clampKeepCount,
  clampRefreshHours,
  DEFAULT_DAILY_WALLPAPER,
  type DailyWallpaperSettings,
} from "@cognia/plugin-contract/types/appearance/daily-wallpaper"

/** See the note on the rotation hook: setTimeout overflows past ~24.8 days. */
const MAX_TIMEOUT_MS = 60 * 60 * 1000

/** Grace period after a failure before trying again. */
export const FAILURE_BACKOFF_MS = 15 * 60 * 1000

/**
 * Shared monotonic epoch across both the background scheduler and the manual
 * "Fetch now" button. Bumping it invalidates any older in-flight response so
 * slow responses can never overwrite newer user operations.
 */
let fetchEpoch = 0

/** Invalidate any in-flight daily wallpaper fetch (e.g. on disable or source switch). */
export function invalidateDailyWallpaperFetches(): void {
  fetchEpoch += 1
}

export function useDailyWallpaper(): void {
  const locale = useLocale()
  const background = useSettingsStore((s) => s.background)
  const setBackground = useSettingsStore((s) => s.setBackground)
  const addWallpaper = useSettingsStore((s) => s.addWallpaper)
  const deleteWallpaper = useSettingsStore((s) => s.deleteWallpaper)

  const daily: DailyWallpaperSettings = {
    ...DEFAULT_DAILY_WALLPAPER,
    ...(background.daily ?? {}),
  }
  const { enabled, providerId, refreshHours, wifiOnly, lastFetchedAt } = daily

  const timerRef = useRef<number | null>(null)
  const inFlightRef = useRef(false)

  // Changing `enabled` or `providerId` supersedes any in-flight fetch immediately.
  useEffect(() => {
    invalidateDailyWallpaperFetches()
  }, [enabled, providerId])

  const runFetch = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    try {
      await runDailyWallpaperFetch({ locale, setBackground, addWallpaper, deleteWallpaper })
    } finally {
      inFlightRef.current = false
    }
  }, [locale, setBackground, addWallpaper, deleteWallpaper])

  useEffect(() => {
    if (typeof window === "undefined") return
    if (!enabled) return

    let disposed = false

    const clear = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    const evaluate = () => {
      if (disposed) return
      clear()

      const live: DailyWallpaperSettings = {
        ...DEFAULT_DAILY_WALLPAPER,
        ...(useSettingsStore.getState().background.daily ?? {}),
      }
      const delay = msUntilNextFetch(live, Date.now())

      if (delay > 0) {
        timerRef.current = window.setTimeout(evaluate, Math.min(delay, MAX_TIMEOUT_MS))
        return
      }

      if (!isOnline() || (live.wifiOnly && isLikelyMeteredConnection())) {
        timerRef.current = window.setTimeout(evaluate, FAILURE_BACKOFF_MS)
        return
      }

      void runFetch()
    }

    evaluate()

    const onOnline = () => evaluate()
    window.addEventListener("online", onOnline)
    return () => {
      disposed = true
      clear()
      window.removeEventListener("online", onOnline)
    }
  }, [enabled, providerId, refreshHours, wifiOnly, lastFetchedAt, daily.lastError?.at, runFetch])
}

/** Milliseconds until the next fetch is owed. Exported for tests. */
export function msUntilNextFetch(settings: DailyWallpaperSettings, now: number): number {
  const periodMs = clampRefreshHours(settings.refreshHours) * 60 * 60 * 1000

  if (settings.lastError) {
    const since = now - settings.lastError.at
    if (since >= 0 && since < FAILURE_BACKOFF_MS) return FAILURE_BACKOFF_MS - since
  }

  if (settings.lastFetchedAt === undefined) return 0
  const elapsed = now - settings.lastFetchedAt
  if (elapsed < 0) return 0
  return Math.max(0, periodMs - elapsed)
}

export interface RunDailyFetchDeps {
  locale: string
  setBackground: (patch: {
    activeId?: string
    enabled?: boolean
    daily: DailyWallpaperSettings
  }) => Promise<void>
  addWallpaper: (wallpaper: Wallpaper) => Promise<void>
  deleteWallpaper: (id: string) => Promise<void>
  /** Injectable for tests and for the manual "fetch now" button. */
  fetch?: typeof fetchDailyWallpaper
}

/**
 * One fetch, plus everything that has to happen around it: persist the result,
 * apply it if asked, record a failure if there was one, and reap whatever
 * retention says is expired.
 */
export async function runDailyWallpaperFetch(deps: RunDailyFetchDeps): Promise<void> {
  const { locale, setBackground, addWallpaper, deleteWallpaper } = deps
  const initialState = useSettingsStore.getState()
  const initialDaily: DailyWallpaperSettings = {
    ...DEFAULT_DAILY_WALLPAPER,
    ...(initialState.background.daily ?? {}),
  }
  if (!initialDaily.enabled) return

  const epoch = ++fetchEpoch
  const startedAccountId = useAccountStore.getState().unlockedAccountId
  const startedProviderId = initialDaily.providerId
  const startedBackgroundEnabled = initialState.background.enabled

  const result = await (deps.fetch ?? fetchDailyWallpaper)({ settings: initialDaily, locale })

  // Re-read live state after the async download; never overwrite newer user
  // choices with the pre-fetch snapshot.
  const currentAccountId = useAccountStore.getState().unlockedAccountId
  const currentState = useSettingsStore.getState()
  const currentDaily: DailyWallpaperSettings = {
    ...DEFAULT_DAILY_WALLPAPER,
    ...(currentState.background.daily ?? {}),
  }

  const stale =
    epoch !== fetchEpoch ||
    currentAccountId !== startedAccountId ||
    !currentDaily.enabled ||
    currentDaily.providerId !== startedProviderId

  if (stale) {
    if (result.ok && !("skipped" in result)) {
      await deleteImage(result.wallpaper.source).catch(() => {})
    }
    return
  }

  if (!result.ok) {
    await setBackground({
      daily: {
        ...currentDaily,
        lastError: { code: result.code, at: Date.now(), status: result.status },
      },
    })
    return
  }

  if ("skipped" in result) {
    await setBackground({
      daily: {
        ...currentDaily,
        lastFetchedAt: Date.now(),
        lastEntryKey: result.entryKey,
        lastError: undefined,
      },
    })
    return
  }

  await addWallpaper(result.wallpaper)

  // Re-check once more after persisting the wallpaper row in case the user
  // turned off daily/background/autoApply while `addWallpaper` awaited.
  const preCommitState = useSettingsStore.getState()
  const preCommitDaily: DailyWallpaperSettings = {
    ...DEFAULT_DAILY_WALLPAPER,
    ...(preCommitState.background.daily ?? {}),
  }
  if (
    epoch !== fetchEpoch ||
    useAccountStore.getState().unlockedAccountId !== startedAccountId ||
    !preCommitDaily.enabled ||
    preCommitDaily.providerId !== startedProviderId
  ) {
    return
  }

  const nextDaily: DailyWallpaperSettings = {
    ...preCommitDaily,
    lastFetchedAt: Date.now(),
    lastEntryKey: result.candidate.entryKey,
    lastError: undefined,
  }
  // If the user explicitly turned off the background layer while this fetch
  // was in flight, keep the wallpaper in the gallery without resurrecting the
  // disabled background.
  const userTurnedBackgroundOff = startedBackgroundEnabled && !preCommitState.background.enabled
  const shouldAutoApply = preCommitDaily.autoApply && !userTurnedBackgroundOff
  await setBackground(
    shouldAutoApply
      ? { activeId: result.wallpaper.id, enabled: true, daily: nextDaily }
      : { daily: nextDaily }
  )

  const after = useSettingsStore.getState()
  const expired = selectExpiredDailyWallpapers(
    after.wallpapers,
    clampKeepCount(preCommitDaily.keepCount),
    after.background.activeId
  )
  for (const wallpaper of expired) {
    await deleteImage(wallpaper.source).catch(() => {})
    await deleteWallpaper(wallpaper.id)
  }
}
