"use client"

// Runtime driver for automatic light/dark switching. Mounted once via
// `AutoModeInitializer`. When `autoMode.enabled`, it re-evaluates the desired
// phase (see `resolveAutoPhase`) on a 1-minute tick and whenever the OS
// `prefers-color-scheme` flips, writing the result ONLY to local `next-themes`
// (`setTheme`) and the device-local account lock-screen theme mirror — never
// overwriting the synced `settings.theme` or `autoMode.lastManualAt` so two
// paired devices with different OS/wallpaper environments never clobber each
// other.
//
// Manual overrides win locally: user-triggered theme switches record a
// device-local timestamp (`recordLocalAutoModeManualOverride`) which suppresses
// auto switches for `snoozeMs` (default 30 min) on this device only.
//
// The `wallpaper` trigger also re-evaluates when the active wallpaper changes
// (a pick, a rotation advance, or a plugin wallpaper registering) and when its
// analysis lands in the cache.

import { useEffect, useRef, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useSettingsStore } from "@/stores/settings"
import { useAccountStore } from "@/stores/account/account-store"
import type { BackgroundSettings, Wallpaper } from "@cognia/plugin-contract/types/appearance/index"
import {
  listPluginWallpapers,
  subscribePluginWallpapers,
} from "@cognia/plugin-contract/lib/plugin/bridge/wallpaper-bridge"
import { isEffectiveSnooze, resolveAutoPhase, type AutoPhase } from "./auto-mode"
import { writeAccountTheme } from "./lock-screen-preferences"
import { findActiveWallpaper } from "./presets"
import { readCachedAnalysisFor, subscribeAnalysisCache } from "./wallpaper-analysis-cache"
import { extremesOf, recommendThemeVariant } from "./wallpaper-legibility"

const TICK_MS = 60_000
const EMPTY_PLUGIN_WALLPAPERS: Wallpaper[] = []
const getServerPluginWallpapers = () => EMPTY_PLUGIN_WALLPAPERS

function systemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  )
}

/**
 * The variant the active wallpaper suits, or null when none is painted or it
 * has not been measured yet (the resolver then follows the system).
 */
export function wallpaperPhase(
  background: BackgroundSettings,
  wallpapers: Wallpaper[] | undefined,
  pluginWallpapers?: Wallpaper[]
): AutoPhase | null {
  const analysis = readCachedAnalysisFor(
    findActiveWallpaper(background, wallpapers, pluginWallpapers)
  )
  if (!analysis) return null
  return recommendThemeVariant({ extremes: extremesOf(analysis), blurPx: background.blurPx })
    .recommended
}

export function useAutoMode(): void {
  const enabled = useSettingsStore((s) => s.autoMode.enabled)
  const trigger = useSettingsStore((s) => s.autoMode.trigger)
  // Which wallpaper is up. Only the `wallpaper` trigger reads it, but a new
  // pick must re-evaluate right away rather than on the next minute tick.
  const followsWallpaper = trigger === "wallpaper"
  const wallpaperKey = useSettingsStore((s) =>
    followsWallpaper && s.background.enabled ? (s.background.activeId ?? "") : ""
  )
  const pluginWallpapers = useSyncExternalStore(
    subscribePluginWallpapers,
    listPluginWallpapers,
    getServerPluginWallpapers
  )
  const { setTheme, theme: liveTheme } = useTheme()
  // next-themes recreates `setTheme` on every theme change (its useCallback
  // depends on the current theme state). Putting `setTheme` in the effect's
  // dependency array caused the effect to re-run synchronously after its own
  // call, racing with async persistence. Keep it in a ref like SettingsSyncProvider.
  const setThemeRef = useRef(setTheme)
  const liveThemeRef = useRef(liveTheme)
  useEffect(() => {
    setThemeRef.current = setTheme
    liveThemeRef.current = liveTheme
  })
  const lastAppliedRef = useRef<AutoPhase | null>(null)

  useEffect(() => {
    if (!enabled) {
      lastAppliedRef.current = null
      return
    }

    const evaluate = () => {
      const state = useSettingsStore.getState()
      const am = state.autoMode
      if (!am.enabled) return
      if (isEffectiveSnooze(am, Date.now())) return

      const desired = resolveAutoPhase(am, {
        now: new Date(),
        systemPrefersDark: systemPrefersDark(),
        wallpaperPhase:
          am.trigger === "wallpaper"
            ? wallpaperPhase(state.background, state.wallpapers, listPluginWallpapers())
            : null,
      })

      if (lastAppliedRef.current === desired && liveThemeRef.current === desired) return
      lastAppliedRef.current = desired
      if (liveThemeRef.current !== desired) {
        setThemeRef.current(desired)
        liveThemeRef.current = desired
      }
      const localAccountId = useAccountStore.getState().unlockedAccountId
      if (localAccountId) {
        writeAccountTheme(localAccountId, desired)
      }
    }

    evaluate()
    const interval = window.setInterval(evaluate, TICK_MS)

    let mql: MediaQueryList | null = null
    if (typeof window.matchMedia === "function") {
      mql = window.matchMedia("(prefers-color-scheme: dark)")
      mql.addEventListener?.("change", evaluate)
    }
    const unsubscribeAnalysis = followsWallpaper ? subscribeAnalysisCache(evaluate) : null

    return () => {
      window.clearInterval(interval)
      mql?.removeEventListener?.("change", evaluate)
      unsubscribeAnalysis?.()
    }
    // Schedule / location edits are picked up by the next tick via getState();
    // only enable/trigger — and, when following it, the wallpaper — re-arm it.
  }, [enabled, trigger, followsWallpaper, wallpaperKey, pluginWallpapers])
}
