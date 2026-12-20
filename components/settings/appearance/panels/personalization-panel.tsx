"use client"

// The Personalization panel: who the app thinks you are, and what it shows
// while it is not letting you in.

import { useEffect, useMemo, useSyncExternalStore } from "react"

import { ensureBootCapability } from "@/lib/boot/capabilities"
import { useSettingsStore } from "@/stores/settings"
import { withAllWallpapers } from "@/lib/appearance/presets"
import {
  listPluginWallpapers,
  subscribePluginWallpapers,
} from "@cognia/plugin-contract/lib/plugin/bridge/wallpaper-bridge"
import type { Wallpaper } from "@cognia/plugin-contract/types/appearance/index"
import {
  DEFAULT_LOCK_SCREEN,
  type LockScreenSettings,
} from "@cognia/plugin-contract/types/appearance/lock-screen"
import { PersonalizationCard } from "../../personalization-card"
import { LockScreenCard } from "../components/lock-screen-card"

const EMPTY_PLUGIN_WALLPAPERS: Wallpaper[] = []
const getServerPluginWallpapers = () => EMPTY_PLUGIN_WALLPAPERS

export function PersonalizationPanel() {
  const wallpapers = useSettingsStore((state) => state.wallpapers)
  const lockScreen = useSettingsStore((state) => state.lockScreen)
  const setLockScreen = useSettingsStore((state) => state.setLockScreen)
  const pluginWallpapers = useSyncExternalStore(
    subscribePluginWallpapers,
    listPluginWallpapers,
    getServerPluginWallpapers
  )
  useEffect(() => {
    void ensureBootCapability("plugin-runtime").catch(() => undefined)
  }, [])

  const gallery = useMemo(
    () => withAllWallpapers(wallpapers, pluginWallpapers),
    [wallpapers, pluginWallpapers]
  )
  const settings: LockScreenSettings = { ...DEFAULT_LOCK_SCREEN, ...(lockScreen ?? {}) }

  return (
    <div className="space-y-4">
      <PersonalizationCard />
      <LockScreenCard
        settings={settings}
        gallery={gallery}
        onChange={(patch) => void setLockScreen(patch)}
      />
    </div>
  )
}
