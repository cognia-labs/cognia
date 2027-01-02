/**
 * Which colours a light or dark page gets from the theme that is on.
 *
 * Pure: it works from a snapshot, so the plugin Theme API, the browser
 * companion and the appliers share it without a store subscription.
 * `lib/appearance/resolve-app-palette` adds plugin themes and accessibility on
 * top; anything that paints should read that one.
 */
import { literalThemeColors } from "@/lib/appearance/theme-token-catalog"
import type {
  ColorThemePreset,
  CustomTheme,
  ThemeColors,
} from "@cognia/plugin-contract/types/plugin/plugin"
import { withAccentColor } from "./palette-recipe"
import { paletteColors } from "./palettes"

export { BUILTIN_GLACIER_WINTER_PACK, BUILTIN_THEME_PACKS } from "@/lib/theme/built-in-theme-packs"

export interface ResolveActiveThemeArgs {
  colorTheme: ColorThemePreset
  resolvedTheme: "light" | "dark"
  activeCustomThemeId: string | null
  customThemes: CustomTheme[]
  /** One accent colour over whichever theme resolved. See {@link withAccentColor}. */
  accentColor?: string | null
}

export interface ResolvedTheme {
  colors: ThemeColors
  themeSource: "preset" | "custom"
}

/** The core token each sidebar slot follows when a theme leaves it alone. */
const SIDEBAR_CORE_SOURCE = {
  sidebar: "background",
  sidebarForeground: "foreground",
  sidebarPrimary: "primary",
  sidebarPrimaryForeground: "primaryForeground",
  sidebarAccent: "accent",
  sidebarAccentForeground: "accentForeground",
  sidebarBorder: "border",
  sidebarRing: "ring",
} as const satisfies Partial<Record<keyof ThemeColors, keyof ThemeColors>>

/**
 * Lay a saved theme over the defaults.
 *
 * A theme that recolours the page but never touches its sidebar would sit next
 * to a default grey one, so an untouched sidebar slot takes the core colour it
 * mirrors. "Untouched" is missing or still at the default. A slot whose core
 * colour is at its default too has nothing to follow and keeps its own.
 */
function savedThemeColors(tokens: Partial<ThemeColors>, variant: "light" | "dark"): ThemeColors {
  const defaults = literalThemeColors(variant)
  const colors: ThemeColors = { ...defaults, ...tokens }
  for (const [slot, core] of Object.entries(SIDEBAR_CORE_SOURCE) as Array<
    [
      keyof typeof SIDEBAR_CORE_SOURCE,
      (typeof SIDEBAR_CORE_SOURCE)[keyof typeof SIDEBAR_CORE_SOURCE],
    ]
  >) {
    if (colors[slot] === defaults[slot] && colors[core] !== defaults[core]) {
      colors[slot] = colors[core]
    }
  }
  return colors
}

/**
 * A saved theme wins over the shipped palette when it exists and has colours
 * for the mode. A row without them, such as one a plugin registered without a
 * palette, leaves the shipped palette showing.
 */
export function resolveActiveThemeColors(args: ResolveActiveThemeArgs): ResolvedTheme {
  const { colorTheme, resolvedTheme, activeCustomThemeId, customThemes, accentColor } = args
  const custom = activeCustomThemeId
    ? customThemes?.find((theme) => theme?.id === activeCustomThemeId)
    : undefined
  const tokens = custom?.tokens?.[resolvedTheme]
  const colors =
    tokens && typeof tokens === "object" && !Array.isArray(tokens)
      ? savedThemeColors(tokens, resolvedTheme)
      : paletteColors(colorTheme, resolvedTheme)
  return {
    colors: withAccentColor(colors, accentColor, resolvedTheme),
    themeSource: custom ? "custom" : "preset",
  }
}
