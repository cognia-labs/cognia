/**
 * Plugin Theme API Implementation
 *
 * Provides theme customization capabilities to plugins as `ctx.theme`. The
 * appearance module contributes it through its manifest's `pluginApi`
 * (`./plugin-api.ts`), so the plugin host builds it without importing this
 * file (ADR-0250 §9, §14). Custom themes are
 * tracked per owning plugin (mirroring the chat-api `ownedByPlugin` pattern)
 * so `clearCustomThemesForPluginContext` can garbage-collect orphan rows when
 * a plugin is disabled — otherwise plugin-injected `CustomTheme` rows linger
 * in Dexie indefinitely (ADR-0007 follow-up).
 */

import { useSettingsStore } from "@/stores/settings/settings-store"
import { getPluginTheme } from "@/lib/theme/theme-registry"
import { createPluginSystemLogger } from "@/lib/plugin/core/logger"
import { createApiGuardedAPI } from "@/lib/plugin/api/api-permission-gate"
import { readAppliedThemeTokens } from "@/lib/plugin/api/theme-tokens"
import { resolveAppPalette } from "../resolve-app-palette"
import { themePointersFor } from "../theme-pointers"
import { themeColorCssVar } from "./themes-bridge"
import { DEFAULT_A11Y } from "@cognia/plugin-contract/types/appearance/index"
import {
  COLOR_THEME_PRESETS,
  type PluginThemeAPI,
  type ThemeMode,
  type ColorThemePreset,
  type ThemeColors,
  type CustomTheme,
  type ThemeState,
} from "@cognia/plugin-contract/types/plugin/plugin"

/**
 * Per-plugin ownership of `CustomTheme` row ids created through the API. The
 * tracking lives only in memory for the current session — cross-restart
 * cleanup is deferred to ADR follow-up (would require a `ownerPluginId`
 * column on the Dexie `customThemes` table).
 */
const ownedByPlugin = new Map<string, Set<string>>()
const scopedColorCleanupsByPlugin = new Map<string, Set<() => void>>()

function assertCustomThemeOwnership(pluginId: string, id: string, op: "update" | "delete"): void {
  if (ownedByPlugin.get(pluginId)?.has(id)) return
  const store = useSettingsStore.getState()
  const existing = store.customThemes.find((theme) => theme.id === id)
  if (existing?.ownerPluginId === pluginId) return
  throw new Error(
    `Plugin "${pluginId}" cannot ${op} custom theme "${id}" — theme is not owned by this plugin`
  )
}

/**
 * Get resolved theme mode (handles 'system' -> 'light' | 'dark')
 */
function getResolvedMode(mode: ThemeMode): "light" | "dark" {
  if (mode === "system") {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
    }
    return "light"
  }
  return mode
}

/** The theme pointers that hold in the mode on screen. */
function pointersFor(state: ReturnType<typeof useSettingsStore.getState>) {
  const resolvedMode = getResolvedMode(state.theme)
  return { resolvedMode, ...themePointersFor(state, resolvedMode) }
}

function getThemeState(): ThemeState {
  const store = useSettingsStore.getState()
  const pointers = pointersFor(store)
  const customTheme = pointers.activeCustomThemeId
    ? store.customThemes.find((theme) => theme.id === pointers.activeCustomThemeId)
    : undefined
  const pluginTheme = pointers.activePluginThemeId
    ? getPluginTheme(pointers.activePluginThemeId)
    : undefined
  // The same layering the page is painted with, minus accessibility: plugins
  // ask what the theme is, not what a high-contrast user sees.
  const palette = resolveAppPalette({
    ...pointers,
    resolvedTheme: pointers.resolvedMode,
    customThemes: store.customThemes,
    accentColor: store.accentColor,
    a11y: { ...DEFAULT_A11Y, wcagTarget: "off" },
    pluginTheme,
  })

  return {
    mode: store.theme,
    resolvedMode: pointers.resolvedMode,
    colorPreset: pointers.colorTheme,
    customThemeId: pointers.activeCustomThemeId,
    activePluginThemeId: pointers.activePluginThemeId,
    activeThemePackId: store.settings?.activeThemePackId ?? null,
    activeThemeSourcePluginId:
      pluginTheme?.pluginId ?? customTheme?.sourcePluginId ?? customTheme?.ownerPluginId ?? null,
    colors: palette.colors,
    themeSource: pluginTheme ? "plugin" : customTheme ? "custom" : "preset",
    // Motion / density / typography / radius are read off the applied CSS rather
    // than the settings store: they can be set by a level, a theme pack or a
    // plugin-contributed density preset, and only the computed value says which
    // won.
    ...readAppliedThemeTokens(),
  }
}

function createThemeChangeKey(state = useSettingsStore.getState()): string {
  const pointers = pointersFor(state)
  const activeCustomTheme = pointers.activeCustomThemeId
    ? state.customThemes.find((theme) => theme.id === pointers.activeCustomThemeId)
    : null
  const applied = readAppliedThemeTokens()

  return JSON.stringify({
    mode: state.theme,
    ...pointers,
    accentColor: state.accentColor,
    activeThemePackId: state.settings?.activeThemePackId ?? null,
    activeCustomTheme,
    density: applied.density,
    motion: applied.motion,
    radius: applied.radius,
  })
}

/**
 * Create the Theme API for a plugin
 */
export function createThemeAPI(pluginId: string): PluginThemeAPI {
  const logger = createPluginSystemLogger(pluginId)
  const api: PluginThemeAPI = {
    getTheme: (): ThemeState => getThemeState(),

    getMode: () => {
      return useSettingsStore.getState().theme
    },

    getResolvedMode: () => {
      const mode = useSettingsStore.getState().theme
      return getResolvedMode(mode)
    },

    setMode: (mode: ThemeMode) => {
      useSettingsStore.getState().setTheme(mode)
      logger.info(`Set theme mode: ${mode}`)
    },

    getColorPreset: () => {
      return pointersFor(useSettingsStore.getState()).colorTheme
    },

    setColorPreset: (preset: ColorThemePreset) => {
      useSettingsStore.getState().chooseTheme({ kind: "preset", id: preset })
      logger.info(`Set color preset: ${preset}`)
    },

    getAvailablePresets: (): ColorThemePreset[] => {
      return [...COLOR_THEME_PRESETS]
    },

    getColors: (): ThemeColors => {
      return getThemeState().colors
    },

    registerCustomTheme: (theme: Omit<CustomTheme, "id">): string => {
      const store = useSettingsStore.getState()
      // The plugin supplies the dual-variant `tokens.{light,dark}` palette.
      // The row is stamped with `ownerPluginId` so it can be garbage-collected
      // across restarts when the plugin is disabled.
      const seed: Omit<CustomTheme, "id"> = {
        name: theme.name,
        baseVariant: theme.baseVariant ?? "light",
        ownerPluginId: pluginId,
        ...(theme.tokens ? { tokens: theme.tokens } : {}),
        ...(theme.derivedVariant ? { derivedVariant: theme.derivedVariant } : {}),
        ...(theme.cssVars ? { cssVars: theme.cssVars } : {}),
      }
      const id = store.createCustomTheme(seed)
      const owned = ownedByPlugin.get(pluginId) ?? new Set<string>()
      owned.add(id)
      ownedByPlugin.set(pluginId, owned)
      logger.info(`Registered custom theme: ${theme.name} (${id})`)
      return id
    },

    updateCustomTheme: (id: string, updates: Partial<CustomTheme>) => {
      assertCustomThemeOwnership(pluginId, id, "update")
      const store = useSettingsStore.getState()
      // Convert to store format
      const storeUpdates: Record<string, unknown> = {}
      if (updates.name) storeUpdates.name = updates.name
      if (updates.baseVariant !== undefined) storeUpdates.baseVariant = updates.baseVariant
      if (updates.derivedVariant !== undefined) storeUpdates.derivedVariant = updates.derivedVariant
      if (updates.tokens !== undefined) storeUpdates.tokens = updates.tokens
      if (updates.cssVars !== undefined) storeUpdates.cssVars = updates.cssVars
      store.updateCustomTheme(id, storeUpdates)
      logger.info(`Updated custom theme: ${id}`)
    },

    deleteCustomTheme: (id: string) => {
      assertCustomThemeOwnership(pluginId, id, "delete")
      const store = useSettingsStore.getState()
      store.deleteCustomTheme(id)
      const owned = ownedByPlugin.get(pluginId)
      if (owned) {
        owned.delete(id)
        if (owned.size === 0) ownedByPlugin.delete(pluginId)
      }
      logger.info(`Deleted custom theme: ${id}`)
    },

    getCustomThemes: (): CustomTheme[] => {
      return useSettingsStore.getState().customThemes
    },

    activateCustomTheme: (id: string) => {
      const store = useSettingsStore.getState()
      store.chooseTheme({ kind: "custom", id })
      logger.info(`Activated custom theme: ${id}`)
    },

    activateRegisteredTheme: (themeId: string | null) => {
      const store = useSettingsStore.getState()
      store.chooseTheme(
        themeId ? { kind: "plugin", id: themeId } : { kind: "preset", id: store.colorTheme }
      )
      logger.info(`Activated registered plugin theme: ${themeId ?? "<none>"}`)
    },

    onThemeChange: (handler: (theme: ThemeState) => void) => {
      let lastState = createThemeChangeKey()

      const unsubscribe = useSettingsStore.subscribe((state) => {
        const currentState = createThemeChangeKey(state)

        if (currentState !== lastState) {
          lastState = currentState
          handler(getThemeState())
        }
      })

      return unsubscribe
    },

    applyScopedColors: (element: HTMLElement, colors: Partial<ThemeColors>) => {
      const originalStyles: Record<string, string> = {}

      Object.entries(colors).forEach(([key, value]) => {
        if (value) {
          const cssVarName = themeColorCssVar(key)
          originalStyles[cssVarName] = element.style.getPropertyValue(cssVarName)
          element.style.setProperty(cssVarName, value)
        }
      })

      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        scopedColorCleanupsByPlugin.get(pluginId)?.delete(cleanup)
        Object.entries(originalStyles).forEach(([cssVarName, value]) => {
          if (value) {
            element.style.setProperty(cssVarName, value)
          } else {
            element.style.removeProperty(cssVarName)
          }
        })
      }

      const tracked = scopedColorCleanupsByPlugin.get(pluginId) ?? new Set<() => void>()
      tracked.add(cleanup)
      scopedColorCleanupsByPlugin.set(pluginId, tracked)

      return cleanup
    },
  }

  // theme:read is a default grant (initializePluginPermissions), so read
  // methods keep working for undeclared plugins; mutations need theme:write.
  return createApiGuardedAPI(
    pluginId,
    api,
    {
      getTheme: "theme:read",
      getMode: "theme:read",
      getResolvedMode: "theme:read",
      setMode: "theme:write",
      getColorPreset: "theme:read",
      setColorPreset: "theme:write",
      getAvailablePresets: "theme:read",
      getColors: "theme:read",
      registerCustomTheme: "theme:write",
      updateCustomTheme: "theme:write",
      deleteCustomTheme: "theme:write",
      getCustomThemes: "theme:read",
      activateCustomTheme: "theme:write",
      activateRegisteredTheme: "theme:write",
      onThemeChange: "theme:read",
      applyScopedColors: "theme:write",
    },
    {
      // Every theme method is synchronous: reads answer without a prompt,
      // changes are refused while theme:write is set to confirm each call.
      callKinds: {
        getTheme: "read",
        getMode: "read",
        getResolvedMode: "read",
        setMode: "effect",
        getColorPreset: "read",
        setColorPreset: "effect",
        getAvailablePresets: "read",
        getColors: "read",
        registerCustomTheme: "effect",
        updateCustomTheme: "effect",
        deleteCustomTheme: "effect",
        getCustomThemes: "read",
        activateCustomTheme: "effect",
        activateRegisteredTheme: "effect",
        onThemeChange: "read",
        applyScopedColors: "effect",
      },
    }
  )
}

/**
 * Plugin-disable hook — delete every `CustomTheme` row this plugin created
 * through `ctx.theme.registerCustomTheme`. The store's `deleteCustomTheme`
 * also lets go of the row in whichever mode used it. Idempotent: a
 * second call for the same plugin is a no-op.
 */
export function clearCustomThemesForPluginContext(pluginId: string): void {
  const store = useSettingsStore.getState()

  // Persistent GC: rows stamped with `ownerPluginId` survive restarts, so the
  // in-memory `ownedByPlugin` map alone would leak them after a reload. Delete
  // every persisted row this plugin owns, unioned with the in-memory set.
  const persisted = store.customThemes.filter((t) => t.ownerPluginId === pluginId).map((t) => t.id)
  const ids = new Set<string>([...(ownedByPlugin.get(pluginId) ?? []), ...persisted])
  for (const id of ids) {
    store.deleteCustomTheme(id)
  }
  ownedByPlugin.delete(pluginId)

  const scopedCleanups = scopedColorCleanupsByPlugin.get(pluginId)
  if (scopedCleanups) {
    for (const cleanup of [...scopedCleanups]) {
      try {
        cleanup()
      } catch {
        // Ignore detached DOM errors during teardown.
      }
    }
    scopedColorCleanupsByPlugin.delete(pluginId)
  }

  // A theme this plugin contributed may be on in either mode. Drop it so that
  // mode falls back to a shipped palette instead of holding a dangling id.
  for (const mode of ["light", "dark"] as const) {
    const { activePluginThemeId } = themePointersFor(useSettingsStore.getState(), mode)
    if (activePluginThemeId?.startsWith(`${pluginId}.`)) {
      store.dropTheme({ kind: "plugin", id: activePluginThemeId })
    }
  }
}

/** Test-only. */
export function __resetThemeApiOwnershipForTesting(): void {
  ownedByPlugin.clear()
  scopedColorCleanupsByPlugin.clear()
}
