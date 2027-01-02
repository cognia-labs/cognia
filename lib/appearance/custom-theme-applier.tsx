"use client"

import { useRef } from "react"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import { setIconThemeHighContrast } from "@/lib/plugin/bridge/icon-theme-high-contrast"
import type { ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import { CSS_VAR_KEYS, applyCssVars, removeCssVars } from "./css-var"
import { BOOT_MIRROR_KEYS } from "./boot-script"
import { pluginThemeBase, resolveAppPalette } from "./resolve-app-palette"
import { THEME_TOKEN_CATALOG, normalizeThemeColors } from "./theme-token-catalog"
import { useActiveTheme } from "./use-active-theme"

/**
 * Mounts at the root layout and writes the palette from `resolveAppPalette`
 * onto `<html>` as inline CSS variables. Three cases:
 *
 *  - The untouched default palette is the stylesheet's own, so nothing is
 *    written and the `:root` / `.dark` rules show.
 *  - A plugin theme paints through its own `<style>` block
 *    (`PluginThemeApplier`); only what the accent colour and the accessibility
 *    settings change goes on top.
 *  - Everything else is written in full.
 */
export function CustomThemeApplier(): null {
  const theme = useActiveTheme()
  // Extra variables from a saved theme that began as a plugin theme
  // (`CustomTheme.cssVars`), so they can be cleared when another one takes over.
  const cssVarsApplied = useRef<string[]>([])

  // Layout effect, deliberately: the `<html>` class flip lands inside
  // next-themes' own passive effect, and these inline vars out-specify the
  // stylesheet. Written from a passive effect they could paint one frame of
  // the outgoing variant before catching up — the flicker users report on
  // theme switch. A layout effect re-stamps the palette inside the same
  // commit, before the browser paints, so no stale-variant frame exists.
  useIsomorphicLayoutEffect(() => {
    if (typeof document === "undefined") return
    const variant = theme.mode
    if (!variant) return // next-themes still hydrating; effect will re-run when settled
    const root = document.documentElement

    const { colors, highContrast, colorblind } = resolveAppPalette({
      ...theme,
      resolvedTheme: variant,
    })
    // File-icon themes carry high-contrast association overrides (VS Code's
    // `highContrast` section); they apply whenever High Contrast wins, even if
    // a plugin colour theme is selected underneath.
    setIconThemeHighContrast(highContrast)

    if (cssVarsApplied.current.length > 0) {
      removeCssVars(root, cssVarsApplied.current)
      cssVarsApplied.current = []
    }

    // While the plugin that owns the theme is still booting, `pluginTheme` is
    // null and the shipped palette is painted until it arrives.
    if (theme.pluginTheme && !highContrast) {
      const base = normalizeThemeColors(pluginThemeBase(theme.pluginTheme, variant), variant)
      clearInlinePalette(root)
      applyTokens(
        root,
        Object.fromEntries(
          Object.entries(colors).filter(([key, value]) => value !== base[key as keyof ThemeColors])
        )
      )
      return
    }

    const stylesheetPalette =
      !highContrast &&
      colorblind === "off" &&
      theme.colorTheme === "default" &&
      !theme.activeCustomThemeId &&
      !theme.accentColor
    if (stylesheetPalette) {
      // The pre-hydration boot script (lib/appearance/boot-script.ts) paints the
      // mirrored palette inline on <html> to avoid a cold-boot flash (and so the
      // lock screen, which renders before this applier mounts, matches the app).
      // That snapshot is never refreshed on a runtime theme switch, and an
      // inline var beats a class toggle, so it has to go for the stylesheet to
      // take over. React never wrote it, hence the unconditional clear.
      clearInlinePalette(root)
      return
    }

    applyTokens(root, colors)
    const saved = theme.activeCustomThemeId
      ? theme.customThemes.find((row) => row.id === theme.activeCustomThemeId)
      : undefined
    if (saved?.cssVars && Object.keys(saved.cssVars).length > 0) {
      cssVarsApplied.current = applyCssVars(root, saved.cssVars)
    }
  }, [theme])

  return null
}

/**
 * Drop every theme token written inline on `<html>`, whoever wrote it: this
 * applier on an earlier pass, or the pre-hydration boot script replaying the
 * mirror (the four shell keys plus, since the lock screen needed it, the whole
 * palette). React never saw the boot script's writes, so no ref can track them.
 */
function clearInlinePalette(root: HTMLElement): void {
  for (const cssVar of CSS_VAR_KEYS) {
    if (root.style.getPropertyValue(cssVar)) root.style.removeProperty(cssVar)
  }
  for (const key of BOOT_MIRROR_KEYS) {
    if (root.style.getPropertyValue(key)) root.style.removeProperty(key)
  }
}

/**
 * Walk the catalog rather than the palette's own keys: the catalog is what
 * knows a token's real custom property (`chart1` → `--chart-1`,
 * `workflowTrigger` → `--wf-trigger`), and iterating it also means an unknown
 * key riding along in a palette never reaches `setProperty`.
 */
function applyTokens(root: HTMLElement, tokens: Partial<ThemeColors>): void {
  for (const def of THEME_TOKEN_CATALOG) {
    const value = tokens[def.key]
    if (!value) continue
    root.style.setProperty(def.cssVar, value)
  }
}
