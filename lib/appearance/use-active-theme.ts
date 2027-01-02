"use client"

import { useMemo, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import {
  listPluginThemes,
  subscribeThemeRegistry,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type { A11ySettings } from "@cognia/plugin-contract/types/appearance/index"
import type { CustomTheme } from "@cognia/plugin-contract/types/plugin/plugin"
import { themeModeFromResolved, type ThemeMode } from "./active-theme-variant"
import { themePointersFor, type ThemePointers } from "./theme-pointers"

const NO_PLUGIN_THEMES: PluginTheme[] = []
const serverPluginThemes = () => NO_PLUGIN_THEMES

/** Everything `resolveAppPalette` and `getShellColors` take, for the mode on screen. */
export interface ActiveTheme extends ThemePointers {
  /** Null until next-themes has settled on a mode. */
  mode: ThemeMode | null
  /** What next-themes reports, for the native bridges that want it verbatim. */
  resolvedTheme: string | undefined
  customThemes: CustomTheme[]
  accentColor: string | null
  a11y: A11ySettings | undefined
  /** The plugin theme that is on, once its plugin has registered it. */
  pluginTheme: PluginTheme | null
}

/**
 * The theme on screen right now, as one value that changes only when the
 * palette could. Spread it into `resolveAppPalette`.
 */
export function useActiveTheme(): ActiveTheme {
  const { resolvedTheme } = useTheme()
  const colorTheme = useSettingsStore((s) => s.colorTheme)
  const activeCustomThemeId = useSettingsStore((s) => s.activeCustomThemeId)
  const activePluginThemeId = useSettingsStore((s) => s.activePluginThemeId)
  const darkModeTheme = useSettingsStore((s) => s.darkModeTheme)
  const customThemes = useSettingsStore((s) => s.customThemes)
  const accentColor = useSettingsStore((s) => s.accentColor)
  const a11y = useSettingsStore((s) => s.settings?.a11y)
  const pluginThemes = useSyncExternalStore(
    subscribeThemeRegistry,
    listPluginThemes,
    serverPluginThemes
  )
  const mode = themeModeFromResolved(resolvedTheme)

  return useMemo(() => {
    const pointers = themePointersFor(
      { colorTheme, activeCustomThemeId, activePluginThemeId, darkModeTheme },
      mode
    )
    return {
      ...pointers,
      mode,
      resolvedTheme,
      customThemes,
      accentColor,
      a11y,
      pluginTheme: pointers.activePluginThemeId
        ? (pluginThemes.find((theme) => theme.id === pointers.activePluginThemeId) ?? null)
        : null,
    }
  }, [
    colorTheme,
    activeCustomThemeId,
    activePluginThemeId,
    darkModeTheme,
    customThemes,
    accentColor,
    a11y,
    pluginThemes,
    mode,
    resolvedTheme,
  ])
}
