/**
 * What a theme shows in a mode: its own colours, or a stand-in.
 *
 *  - `authored`: the theme has a palette of its own for this mode.
 *  - `derived`: it has only the other mode's; this one was worked out from it
 *    (`deriveOppositeVariant`) when the theme was imported or copied.
 *  - `fixed`: a plugin theme is a single palette, painted as it is in both
 *    modes.
 *  - `dormant`: **intentionally dormant.** A saved row without `tokens` (a
 *    plugin's `ctx.theme.registerCustomTheme` call that sent no palette) paints
 *    nothing: `resolveActiveThemeColors` shows the shipped palette under it. The
 *    row can still be picked, so the gallery has to say it has no colours
 *    (`components/settings/appearance/components/palette-gallery.tsx`).
 *
 * Mirrors the rule in `lib/themes/index.ts` (`resolveActiveThemeColors`); the
 * test checks the two against each other.
 */

import type { CustomTheme } from "@cognia/plugin-contract/types/plugin/plugin"

export type ThemeMode = "light" | "dark"

/** See the module doc. `dormant` is intentional dormancy. */
export type ActiveThemeVariantKind = "authored" | "derived" | "fixed" | "dormant"

export interface ActiveThemeVariant {
  kind: ActiveThemeVariantKind
  mode: ThemeMode
  /**
   * The mode the theme was made for. `null` for a row that records neither
   * `baseVariant` nor `derivedVariant`.
   */
  themeVariant: ThemeMode | null
}

/**
 * The mode the appliers paint for a `next-themes` `resolvedTheme`: anything but
 * `"light"` reads as dark, exactly as `CustomThemeApplier` does. `null` while
 * next-themes is still hydrating, when no mode has been painted yet.
 */
export function themeModeFromResolved(resolvedTheme: string | undefined | null): ThemeMode | null {
  if (!resolvedTheme) return null
  return resolvedTheme === "light" ? "light" : "dark"
}

function opposite(mode: ThemeMode): ThemeMode {
  return mode === "light" ? "dark" : "light"
}

/** The variant a custom theme was authored in, by the same precedence the resolver uses. */
export function customThemeBaseVariant(theme: CustomTheme): ThemeMode | null {
  if (theme.baseVariant) return theme.baseVariant
  if (theme.derivedVariant) return opposite(theme.derivedVariant)
  return null
}

/** What an active custom theme contributes in `mode`. */
export function customThemeVariantIn(theme: CustomTheme, mode: ThemeMode): ActiveThemeVariant {
  const themeVariant = customThemeBaseVariant(theme)
  // Same rule as `resolveActiveThemeColors`: only the row's `tokens` paint.
  if (theme.tokens?.[mode]) {
    return { kind: theme.derivedVariant === mode ? "derived" : "authored", mode, themeVariant }
  }
  return { kind: "dormant", mode, themeVariant }
}

/** Minimal shape of a registered plugin theme this module reads. */
export interface PluginThemeVariantSource {
  variant?: ThemeMode
  isDark?: boolean
}

/** What a directly activated plugin theme contributes in `mode`. */
export function pluginThemeVariantIn(
  theme: PluginThemeVariantSource,
  mode: ThemeMode
): ActiveThemeVariant {
  const themeVariant: ThemeMode | null =
    theme.variant ?? (theme.isDark === true ? "dark" : theme.isDark === false ? "light" : null)
  return { kind: themeVariant === mode ? "authored" : "fixed", mode, themeVariant }
}
