/**
 * The appearance module's plugin host API (ADR-0250 §9, §14 `pluginApi`): a
 * plugin's `ctx.theme`, and the `themes` and `theme-pack` module bridges that
 * register the `themes` and `themePacks` entries of its manifest. The plugin
 * host reaches all three through `lib/plugin/core/module-plugin-api.ts`, so it
 * imports none of the appearance code that parses and paints a theme.
 *
 * Dropping the `themes` bridge also deletes the custom themes the plugin
 * created through `ctx.theme.registerCustomTheme`, persisted rows included:
 * the host drops both bridges on every teardown, loading this file when it
 * has not loaded yet, so a plugin that never built a context this session
 * still leaves no orphan theme behind.
 */

import { loggers } from "@/lib/plugin/core/logger"
import type { ModulePluginApiContribution } from "@/types/plugin/module-plugin-api"
import { clearCustomThemesForPluginContext, createThemeAPI } from "./theme-api"
import { getPluginThemesBridge } from "./themes-bridge"

export const pluginApi: ModulePluginApiContribution = {
  namespaces: { theme: (pluginId) => createThemeAPI(pluginId) },
  bridges: {
    themes: {
      // Failures are collected per contribution and logged, never thrown, so
      // one bad theme cannot block the rest of the plugin's contributions.
      register: async (ctx) => {
        const result = await getPluginThemesBridge().registerPluginThemes(
          ctx.pluginId,
          ctx.manifest.name,
          ctx.manifest,
          ctx.installRoot
        )
        if (result.errors.length > 0) {
          loggers.manager.warn(
            `[plugin:${ctx.pluginId}] ${result.errors.length} theme contribution(s) failed; ${result.registered} registered.`
          )
        }
      },
      unregister: (pluginId) => {
        getPluginThemesBridge().unregisterPluginThemes(pluginId)
        clearCustomThemesForPluginContext(pluginId)
      },
    },
    "theme-pack": {
      register: async (ctx) => {
        await getPluginThemesBridge().registerPluginThemePacks(
          ctx.pluginId,
          ctx.manifest.name,
          ctx.manifest,
          ctx.installRoot
        )
      },
      unregister: (pluginId) => {
        getPluginThemesBridge().unregisterPluginThemePacks(pluginId)
      },
    },
  },
}
