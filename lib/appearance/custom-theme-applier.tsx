"use client"

import { useRef, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import { useSettingsStore } from "@/stores/settings"
import { setIconThemeHighContrast } from "@/lib/plugin/bridge/icon-theme-high-contrast"
import {
  listPluginThemes,
  subscribeThemeRegistry,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { colorblindThemeOverrides } from "@/lib/appearance/colorblind-palettes"
import { targetRatio } from "@/lib/appearance/contrast-audit"
import { ensureForegroundContrast } from "@/lib/appearance/ensure-contrast"
import { DEFAULT_A11Y } from "@cognia/plugin-contract/types/appearance/index"
import type { ResolvedThemeColors, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import { CSS_VAR_KEYS, applyCssVars, removeCssVars } from "./css-var"
import { BOOT_MIRROR_KEYS } from "./boot-script"
import { resolveAppPalette } from "./resolve-app-palette"
import { THEME_TOKEN_CATALOG } from "./theme-token-catalog"

const EMPTY_PLUGIN_THEMES: PluginTheme[] = []
const getServerPluginThemes = () => EMPTY_PLUGIN_THEMES

/**
 * Mounts at the root layout and writes resolved theme tokens onto `<html>`
 * as inline CSS variables. Covers both custom themes AND color presets —
 * `resolveActiveThemeColors` always returns the correct palette, so we apply
 * it unconditionally. When the resolved colors match the default preset we
 * clear the inline vars so the `:root` / `.dark` stylesheet rules serve as
 * the single source of truth (avoids redundancy and keeps the cascade clean).
 *
 * Subscribes minimally — only the active id, the customThemes list, the
 * colorTheme preset, and the resolved theme — so unrelated settings updates
 * don't re-render this.
 */
export function CustomThemeApplier(): null {
  const activeCustomThemeId = useSettingsStore((s) => s.activeCustomThemeId)
  const activePluginThemeId = useSettingsStore((s) => s.activePluginThemeId)
  const accentColor = useSettingsStore((s) => s.accentColor)
  const customThemes = useSettingsStore((s) => s.customThemes)
  const colorTheme = useSettingsStore((s) => s.colorTheme)
  const a11y = useSettingsStore((s) => s.settings?.a11y)
  const { resolvedTheme } = useTheme()
  const pluginThemes = useSyncExternalStore(
    subscribeThemeRegistry,
    listPluginThemes,
    getServerPluginThemes
  )
  const lastApplied = useRef(false)
  // Extra CSS vars carried by a cloned `cssVariables` plugin theme
  // (`CustomTheme.cssVars`), tracked separately so we can clear them cleanly
  // when the active theme changes or a plugin theme takes over.
  const cssVarsApplied = useRef<string[]>([])

  // Layout effect, deliberately: the `<html>` class flip lands inside
  // next-themes' own passive effect, and these inline vars out-specify the
  // stylesheet. Written from a passive effect they could paint one frame of
  // the outgoing variant before catching up — the flicker users report on
  // theme switch. A layout effect re-stamps the palette inside the same
  // commit, before the browser paints, so no stale-variant frame exists.
  useIsomorphicLayoutEffect(() => {
    if (typeof document === "undefined") return
    if (!resolvedTheme) return // next-themes still hydrating; effect will re-run when settled
    const root = document.documentElement
    const variant: "light" | "dark" = resolvedTheme === "light" ? "light" : "dark"

    const colorblind = a11y?.colorblindMode ?? "off"
    const activePluginTheme = activePluginThemeId
      ? (pluginThemes.find((t) => t.id === activePluginThemeId) ?? null)
      : null

    // Resolve the unified palette first so high-contrast, colorblind, and WCAG
    // contrast rules follow the exact same layering whether a built-in, custom,
    // or directly-activated plugin theme is active.
    const resolved = resolveAppPalette({
      colorTheme,
      resolvedTheme: variant,
      activeCustomThemeId,
      customThemes,
      accentColor,
      a11y,
      pluginTheme: activePluginTheme,
    })
    const tokens = resolved.colors
    const hcOverride = resolved.highContrast
    // File-icon themes carry high-contrast association overrides (VS Code's
    // `highContrast` section); they apply whenever High Contrast wins, even if
    // a plugin colour theme is selected underneath.
    setIconThemeHighContrast(hcOverride)

    // A directly-activated *registered* plugin theme owns the base cascade via
    // `<style id="cognia-plugin-theme">` (PluginThemeApplier) unless High
    // Contrast overrides it. Clear our inline base vars so the plugin's styles
    // shine through, then overlay ONLY accessibility adjustments (colorblind
    // overrides and WCAG foreground hardening nudges) inline on `:root` so
    // a11y settings are never bypassed by plugin themes.
    // If `activePluginThemeId` is set during cold start before the plugin has
    // registered, `activePluginTheme` is null and we fall through to
    // paint the fallback preset/custom + a11y palette cleanly until it arrives.
    if (activePluginTheme && !hcOverride) {
      clearInlinePalette(root)
      if (cssVarsApplied.current.length > 0) {
        removeCssVars(root, cssVarsApplied.current)
        cssVarsApplied.current = []
      }
      const overlays: Partial<ThemeColors> = { ...colorblindThemeOverrides(colorblind) }
      const wcagTarget = a11y?.wcagTarget ?? DEFAULT_A11Y.wcagTarget
      const enforcement = a11y?.enforcement ?? DEFAULT_A11Y.enforcement
      const ratio = targetRatio(wcagTarget)
      if (ratio > 0 && enforcement === "warn+fix") {
        // Re-check only tokens that needed contrast nudging on top of the plugin theme.
        const unhardened = resolveAppPalette({
          colorTheme,
          resolvedTheme: variant,
          activeCustomThemeId,
          customThemes,
          accentColor,
          a11y: { ...DEFAULT_A11Y, ...(a11y ?? {}), wcagTarget: "off" },
          pluginTheme: activePluginTheme,
        }).colors
        const hardened = ensureForegroundContrast(unhardened, ratio)
        if (hardened !== unhardened) {
          for (const def of THEME_TOKEN_CATALOG) {
            if (hardened[def.key] !== unhardened[def.key]) {
              overlays[def.key] = hardened[def.key]
            }
          }
        }
      }
      const hasOverlays = Object.keys(overlays).length > 0
      if (hasOverlays) {
        applyPartialTokens(root, overlays)
      }
      lastApplied.current = hasOverlays
      return
    }

    // Decide whether the inline `:root` write is necessary. When there is
    // no a11y override AND the base resolved to the default preset for the
    // active variant, fall back to the stylesheet `:root`/`.dark` rule.
    // An accent override retints the default preset, so it can no longer defer
    // to the globals.css :root/.dark rules — force the inline write path.
    const usingDefaultBase =
      !hcOverride && colorTheme === "default" && !activeCustomThemeId && !accentColor
    const usingExtras = colorblind !== "off"

    if (usingDefaultBase && !usingExtras) {
      // The pre-hydration boot script (lib/appearance/boot-script.ts) paints the
      // mirrored palette inline on <html> to avoid a cold-boot flash (and so the
      // lock screen, which renders before this applier mounts, matches the app).
      // That snapshot reflects the boot-time variant and is never refreshed on a
      // runtime theme switch, so for the default preset — already governed by
      // the globals.css :root/.dark rules — we must drop it. Otherwise the stale
      // inline values keep overriding the stylesheet after a switch (e.g. the
      // dark shell background bleeding into light mode); and because an inline
      // var beats a class toggle, the theme only "catches up" a frame later via
      // this effect — the flicker users report. React never wrote these (the
      // boot script did), so this is unconditional rather than gated on
      // `lastApplied`. Clearing them lets the class toggle alone repaint the
      // default theme synchronously, flicker-free.
      clearInlinePalette(root)
      lastApplied.current = false
      if (cssVarsApplied.current.length > 0) {
        removeCssVars(root, cssVarsApplied.current)
        cssVarsApplied.current = []
      }
      return
    }

    // `tokens` is already contrast-hardened by `resolveAppPalette`: any preset /
    // custom / imported theme whose foreground clashes with its surface (notably
    // secondary buttons in dark mode) has had it nudged to WCAG AA. The default
    // theme short-circuits above and is governed by `globals.css`, so that only
    // ever touches inline-applied palettes.
    applyTokens(root, tokens)
    lastApplied.current = true

    // A custom theme cloned from a `cssVariables` plugin theme carries the
    // author's extra `--*` overrides in `cssVars`. Apply them after the
    // structured tokens so the cloned theme renders identically to the
    // directly-activated plugin theme. Clear the previous set first.
    if (cssVarsApplied.current.length > 0) {
      removeCssVars(root, cssVarsApplied.current)
      cssVarsApplied.current = []
    }
    const activeRow = activeCustomThemeId
      ? customThemes.find((tm) => tm.id === activeCustomThemeId)
      : undefined
    if (activeRow?.cssVars && Object.keys(activeRow.cssVars).length > 0) {
      cssVarsApplied.current = applyCssVars(root, activeRow.cssVars)
    }
  }, [
    activeCustomThemeId,
    activePluginThemeId,
    accentColor,
    customThemes,
    colorTheme,
    resolvedTheme,
    a11y,
    pluginThemes,
  ])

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
function applyTokens(root: HTMLElement, tokens: ResolvedThemeColors): void {
  for (const def of THEME_TOKEN_CATALOG) {
    const value = tokens[def.key]
    if (!value) continue
    root.style.setProperty(def.cssVar, value)
  }
}

function applyPartialTokens(root: HTMLElement, tokens: Partial<ThemeColors>): void {
  for (const def of THEME_TOKEN_CATALOG) {
    const value = tokens[def.key]
    if (!value) continue
    root.style.setProperty(def.cssVar, value)
  }
}
