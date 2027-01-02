"use client"

import { useEffect, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import { useSettingsStore } from "@/stores/settings"
import {
  ensureBootCapability,
  getBootCapabilitySnapshot,
  isBootCapabilityReady,
  subscribeBootCapabilities,
} from "@/lib/boot/capabilities"
import {
  listPluginThemes,
  subscribeThemeRegistry,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { themeModeFromResolved } from "./active-theme-variant"
import { themePointersFor } from "./theme-pointers"

/**
 * Applies a directly-activated plugin theme (`settings.activePluginThemeId`)
 * as a scoped `<style data-plugin-theme="<pluginId>">:root{…}</style>` block
 * in `<head>` — the runtime consumer that ADR-0026 §3 §D promised but never
 * shipped.
 *
 * Coordination with `CustomThemeApplier` and accessibility overlays:
 * - High Contrast (`a11y.highContrast === "light" | "dark"`) takes precedence
 *   over every base theme, including plugin themes. While High Contrast is on,
 *   this applier removes the raw plugin `<style>` block so `CustomThemeApplier`
 *   paints the high-contrast palette cleanly without raw plugin tokens leaking.
 * - Colorblindness overlays are applied inline on `<html>` by
 *   `CustomThemeApplier`, out-specifying the `:root{…}` rule written here.
 *
 * Cold-start safety: on initial mount the plugin runtime may not have booted
 * yet (or may be on-demand under the `main` boot profile). When an
 * `activePluginThemeId` is persisted we request `"plugin-runtime"` and keep
 * the persisted selection intact while waiting; only once `"plugin-runtime"`
 * reports ready and the theme is still absent do we clear the dangling id.
 */

const STYLE_ELEMENT_ID = "cognia-plugin-theme"

// Stable empty snapshot for SSR / pre-registration renders — same rationale
// as the theme tab's registry subscription.
const EMPTY_PLUGIN_THEMES: PluginTheme[] = []
function getServerPluginThemes(): PluginTheme[] {
  return EMPTY_PLUGIN_THEMES
}

function getServerBootSnapshot(): number {
  return 0
}

/**
 * Serialize a CSS-variable map into a `:root{…}` rule. Defensive: only
 * `--*` names and values free of characters that could break out of the
 * declaration block are emitted. The themes-bridge already sanitizes
 * plugin-supplied values, so this is belt-and-suspenders.
 */
export function serializePluginThemeCss(vars: Record<string, string>): string {
  const decls: string[] = []
  for (const [name, value] of Object.entries(vars)) {
    if (!name.startsWith("--")) continue
    if (typeof value !== "string" || value.length === 0) continue
    if (/[<>{};]/.test(value)) continue
    decls.push(`${name}: ${value};`)
  }
  return `:root{${decls.join(" ")}}`
}

export function PluginThemeApplier(): null {
  const { resolvedTheme } = useTheme()
  const activePluginThemeId = useSettingsStore(
    (s) => themePointersFor(s, themeModeFromResolved(resolvedTheme)).activePluginThemeId
  )
  const highContrast = useSettingsStore((s) => s.settings?.a11y?.highContrast ?? "off")
  const dropTheme = useSettingsStore((s) => s.dropTheme)
  const pluginThemes = useSyncExternalStore(
    subscribeThemeRegistry,
    listPluginThemes,
    getServerPluginThemes
  )
  const bootVersion = useSyncExternalStore(
    subscribeBootCapabilities,
    getBootCapabilitySnapshot,
    getServerBootSnapshot
  )
  const pluginRuntimeReady = isBootCapabilityReady("plugin-runtime")

  // A layout effect, like `CustomThemeApplier`'s: that one clears the inline
  // palette in the same commit, so writing this later would show a frame of the
  // stylesheet's default whenever a mode switch lands on a plugin theme.
  useIsomorphicLayoutEffect(() => {
    if (typeof document === "undefined") return
    const existing = document.getElementById(STYLE_ELEMENT_ID)

    if (!activePluginThemeId) {
      existing?.remove()
      return
    }

    const theme = pluginThemes.find((t) => t.id === activePluginThemeId)
    if (!theme) {
      existing?.remove()
      if (!pluginRuntimeReady) {
        // Plugin registration hasn't completed yet (or is lazy on this route).
        // Trigger plugin-runtime boot and preserve the user's saved selection
        // until initialization completes.
        void ensureBootCapability("plugin-runtime").catch(() => undefined)
        return
      }
      // Plugin runtime is ready and the theme is still missing — owning plugin
      // was disabled or uninstalled, so this mode goes back to a shipped palette.
      dropTheme({ kind: "plugin", id: activePluginThemeId })
      return
    }

    // High Contrast replaces the entire theme palette; suppress raw plugin CSS
    // vars while HC is active so CustomThemeApplier owns the cascade cleanly.
    if (highContrast === "light" || highContrast === "dark") {
      existing?.remove()
      return
    }

    // `variables` already carries the full map (raw cssVars for CSS-var
    // themes, colorsToVariables(colors) for structured ones); merge cssVars
    // to be certain every declared override lands.
    const vars = { ...theme.variables, ...(theme.cssVars ?? {}) }
    const css = serializePluginThemeCss(vars)

    const el = existing ?? document.createElement("style")
    if (!existing) {
      el.id = STYLE_ELEMENT_ID
      document.head.appendChild(el)
    }
    el.setAttribute("data-plugin-theme", theme.pluginId ?? "")
    el.setAttribute("data-theme-id", theme.id)
    if (el.textContent !== css) el.textContent = css
  }, [activePluginThemeId, highContrast, pluginThemes, pluginRuntimeReady, bootVersion, dropTheme])

  // Remove the block on unmount (e.g. app teardown) so a stale theme never
  // outlives the applier.
  useEffect(() => {
    return () => {
      if (typeof document === "undefined") return
      document.getElementById(STYLE_ELEMENT_ID)?.remove()
    }
  }, [])

  return null
}
