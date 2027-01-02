"use client"

import { useEffect, useSyncExternalStore } from "react"

import { usePlatform } from "@/hooks/use-platform"
import { getShellColors } from "@/lib/appearance/shell-sync"
import { useActiveTheme } from "@/lib/appearance/use-active-theme"
import {
  getMobileBootSnapshot,
  getServerMobileBootSnapshot,
  subscribeMobileBoot,
} from "@/lib/boot/mobile-boot-stages"
import { syncWithTheme as syncNavBar } from "@/lib/capacitor/navigation-bar"
import { registerNativePlugins } from "@/lib/capacitor/register-plugins"
import { syncWithTheme as syncStatusBar } from "@/lib/capacitor/status-bar"

/**
 * Keeps the Capacitor Android/iOS status bar, navigation bar, and Android
 * DecorView background aligned with the resolved appearance palette on
 * pre-main gates (`CloudSignInGate`, `OnboardingGate`) as well as the main
 * workspace. Stands aside while `<AppSplash>` owns the screen so the deep-navy
 * splash frame is not repainted underneath it.
 */
export function MobileSystemChromeSync(): null {
  const platform = usePlatform()
  const splashOverlayVisible = useSyncExternalStore(
    subscribeMobileBoot,
    () => getMobileBootSnapshot().overlayVisible,
    () => getServerMobileBootSnapshot().overlayVisible
  )
  const activeTheme = useActiveTheme()

  useEffect(() => {
    const { resolvedTheme } = activeTheme
    if (platform !== "mobile" || splashOverlayVisible || !resolvedTheme) return
    let cancelled = false
    const shellColors = getShellColors(activeTheme, resolvedTheme)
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
  }, [platform, splashOverlayVisible, activeTheme])

  return null
}

export default MobileSystemChromeSync
