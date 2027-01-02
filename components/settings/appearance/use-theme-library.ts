"use client"

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import { themeModeFromResolved, type ThemeMode } from "@/lib/appearance/active-theme-variant"
import { resolveAppPalette } from "@/lib/appearance/resolve-app-palette"
import { themeChoiceOf, themePointersFor } from "@/lib/appearance/theme-pointers"
import { ensureBootCapability } from "@/lib/boot/capabilities"
import {
  listPluginThemes,
  subscribeThemeRegistry,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { useSettingsStore } from "@/stores/settings"
import type {
  ColorThemePreset,
  ResolvedThemeColors,
  ThemeChoice,
} from "@cognia/plugin-contract/types/plugin/plugin"
import { findThemeEntry, listThemeEntries, type ThemeEntry } from "./theme-library"

const NO_PLUGIN_THEMES: PluginTheme[] = []
const serverPluginThemes = () => NO_PLUGIN_THEMES

export interface ThemeLibrary {
  entries: ThemeEntry[]
  pluginThemes: PluginTheme[]
  /** The palette under a theme that has no colours of its own. */
  colorTheme: ColorThemePreset
  /** The mode on screen. */
  mode: ThemeMode
  /** Dark mode has a theme of its own. */
  paired: boolean
  choices: Record<ThemeMode, ThemeChoice>
  nameOf: (choice: ThemeChoice) => string
  /** What each mode looks like now, accent colour and accessibility included. */
  painted: Record<ThemeMode, ResolvedThemeColors>
  /** The same without the accent colour, for the accent swatches. */
  plain: Record<ThemeMode, ResolvedThemeColors>
}

/** The themes there are, and which of them light and dark mode use. */
export function useThemeLibrary(): ThemeLibrary {
  const tName = useTranslations("settings.appearance.palettes.names")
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
  useEffect(() => {
    void ensureBootCapability("plugin-runtime").catch(() => undefined)
  }, [])

  const entries = useMemo(
    () => listThemeEntries({ customThemes, pluginThemes, paletteName: (id) => tName(id) }),
    [customThemes, pluginThemes, tName]
  )

  const modes = useMemo(() => {
    const inMode = (mode: ThemeMode) => {
      const pointers = themePointersFor(
        { colorTheme, activeCustomThemeId, activePluginThemeId, darkModeTheme },
        mode
      )
      const theme = {
        ...pointers,
        resolvedTheme: mode,
        customThemes,
        a11y,
        pluginTheme: pluginThemes.find((theme) => theme.id === pointers.activePluginThemeId),
      }
      return {
        choice: themeChoiceOf(pointers),
        painted: resolveAppPalette({ ...theme, accentColor }).colors,
        plain: resolveAppPalette(theme).colors,
      }
    }
    const light = inMode("light")
    const dark = inMode("dark")
    return {
      choices: { light: light.choice, dark: dark.choice },
      painted: { light: light.painted, dark: dark.painted },
      plain: { light: light.plain, dark: dark.plain },
    }
  }, [
    colorTheme,
    activeCustomThemeId,
    activePluginThemeId,
    darkModeTheme,
    customThemes,
    pluginThemes,
    accentColor,
    a11y,
  ])

  const nameOf = useCallback(
    (choice: ThemeChoice) => findThemeEntry(entries, choice)?.name ?? tName(colorTheme),
    [entries, tName, colorTheme]
  )

  return {
    entries,
    pluginThemes,
    colorTheme,
    mode: themeModeFromResolved(resolvedTheme) ?? "light",
    paired: darkModeTheme !== null,
    nameOf,
    ...modes,
  }
}
