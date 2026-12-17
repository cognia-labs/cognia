"use client"

import { useEffect, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"

import { usePlatform } from "@/hooks/use-platform"
import { getShellColors } from "@/lib/appearance/shell-sync"
import {
  getMobileBootSnapshot,
  getServerMobileBootSnapshot,
  subscribeMobileBoot,
} from "@/lib/boot/mobile-boot-stages"
import { syncWithTheme as syncNavBar } from "@/lib/capacitor/navigation-bar"
import { registerNativePlugins } from "@/lib/capacitor/register-plugins"
import { syncWithTheme as syncStatusBar } from "@/lib/capacitor/status-bar"
import {
  listPluginThemes,
  subscribeThemeRegistry,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { useSettingsStore } from "@/stores/settings"

const EMPTY_PLUGIN_THEMES: PluginTheme[] = []
const getServerPluginThemes = () => EMPTY_PLUGIN_THEMES

/**
 * Keeps the Capacitor Android/iOS status bar, navigation bar, and Android
 * DecorView background aligned with the resolved appearance palette on
 * pre-main gates (`CloudSignInGate`, `OnboardingGate`) as well as the main
 * workspace. Stands aside while `<AppSplash>` owns the screen so the deep-navy
 * splash frame is not repainted underneath it.
 */
export function MobileSystemChromeSync(): null {
  const platform = usePlatform()
  const { resolvedTheme } = useTheme()
  const splashOverlayVisible = useSyncExternalStore(
    subscribeMobileBoot,
    () => getMobileBootSnapshot().overlayVisible,
    () => getServerMobileBootSnapshot().overlayVisible
  )
  const colorTheme = useSettingsStore((s) => s.colorTheme)
  const activeCustomThemeId = useSettingsStore((s) => s.activeCustomThemeId)
  const activePluginThemeId = useSettingsStore((s) => s.activePluginThemeId)
  const accentColor = useSettingsStore((s) => s.accentColor)
  const customThemes = useSettingsStore((s) => s.customThemes)
  const a11y = useSettingsStore((s) => s.settings?.a11y)
  const pluginThemes = useSyncExternalStore(
    subscribeThemeRegistry,
    listPluginThemes,
    getServerPluginThemes
  )
  const activePluginTheme = activePluginThemeId
    ? (pluginThemes.find((theme) => theme.id === activePluginThemeId) ?? null)
    : null

  useEffect(() => {
    if (platform !== "mobile" || splashOverlayVisible || !resolvedTheme) return
    let cancelled = false
    const shellColors = getShellColors(
      {
        colorTheme,
        activeCustomThemeId,
        customThemes,
        accentColor,
        a11y,
        pluginTheme: activePluginTheme,
      },
      resolvedTheme
    )
    void registerNativePlugins()
      .catch(() => undefined)
      .then(() => {
        if (cancelled) return
        void syncStatusBar(resolvedTheme, shellColors.backgroundHex)
        void syncNavBar(resolvedTheme, shellColors.backgroundHex)
      })
    return () => {
      cancelled = true
    }
  }, [
    platform,
    splashOverlayVisible,
    resolvedTheme,
    colorTheme,
    activeCustomThemeId,
    accentColor,
    customThemes,
    a11y,
    activePluginTheme,
  ])

  return null
}

export default MobileSystemChromeSync
