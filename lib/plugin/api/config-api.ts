/**
 * Plugin Configuration API — typed runtime access to a plugin's own
 * declarative configuration (`manifest.configSchema`). Reads are seeded with
 * schema defaults so a key is non-`undefined` even before the user opens the
 * settings form; `update` validates the changed key against the schema,
 * persists, and fans the change out via the manager's config-change pipeline.
 *
 * `onChange` subscribers fire for changes from ANY source (the settings form,
 * another plugin path, or `ctx.configuration.update`) because the manager calls
 * {@link emitPluginConfigChange} from its `notifyPluginConfigChanged` choke.
 */

import { usePluginStore } from "@/stores/plugin-runtime"
import { applyPluginConfig } from "@/lib/plugin/core/apply-plugin-config"
import { validatePluginConfig } from "@/lib/plugin/core/validation"
import { seedPluginConfigDefaults } from "@/lib/plugin/core/config-defaults"
import { resolvePluginRuntimeConfig } from "@/lib/plugin/core/config-references"
import { loggers } from "../core/logger"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import type { PluginConfigAPI } from "@cognia/plugin-contract/types/plugin/plugin"

/** Minimal manager surface the config API depends on (avoids a type cycle). */
interface ConfigManager {
  notifyPluginConfigChanged: (pluginId: string, config: Record<string, unknown>) => Promise<void>
}

// Per-plugin change listeners. Fired by `emitPluginConfigChange`, which the
// manager calls from its single config-change fan-out point.
const listeners = new Map<string, Set<(config: Record<string, unknown>) => void>>()

// Host-side observers of every plugin's config (the cogset write-through,
// ADR-0209). Separate from `listeners`, which are a plugin's own subscribers.
const anyListeners = new Set<(pluginId: string, config: Record<string, unknown>) => void>()

/** Observe config changes for every plugin. Returns the unsubscribe. */
export function subscribeAnyPluginConfigChange(
  listener: (pluginId: string, config: Record<string, unknown>) => void
): () => void {
  anyListeners.add(listener)
  return () => {
    anyListeners.delete(listener)
  }
}

/**
 * Notify config observers. `config` is the SAVED form (`$KEYCHAIN` stand-ins,
 * the person's `$ENV:` references): host observers get it as it is, so the
 * cogset write-through copies references rather than their values; the
 * plugin's own `ctx.configuration.onChange` subscribers get what the plugin
 * reads (`resolvePluginRuntimeConfig`).
 */
export function emitPluginConfigChange(pluginId: string, config: Record<string, unknown>): void {
  for (const listener of anyListeners) {
    try {
      listener(pluginId, config)
    } catch (error) {
      loggers.manager.warn(`[plugin:${pluginId}] host config observer threw (ignored):`, error)
    }
  }
  const set = listeners.get(pluginId)
  if (!set) return
  const resolved = resolvePluginRuntimeConfig(
    pluginId,
    usePluginStore.getState().plugins[pluginId]?.manifest,
    config
  )
  for (const cb of set) {
    try {
      cb(resolved)
    } catch (error) {
      loggers.manager.warn(`[plugin:${pluginId}] config onChange listener threw (ignored):`, error)
    }
  }
}

/** Plugin-disable hook: drop every `ctx.configuration.onChange` listener registered by `pluginId`. */
export function clearPluginConfigListeners(pluginId: string): void {
  listeners.delete(pluginId)
}

/** Test-only: clear all registered config listeners. */
export function __resetConfigListenersForTesting(): void {
  listeners.clear()
  anyListeners.clear()
}

export function createConfigAPI(pluginId: string, manager: ConfigManager): PluginConfigAPI {
  function liveConfig(): Record<string, unknown> {
    const plugin = usePluginStore.getState().plugins[pluginId]
    if (!plugin) return {}
    // Seed schema defaults so reads are non-undefined even before persistence,
    // then resolve keychain stand-ins and the person's `$ENV:` references.
    return resolvePluginRuntimeConfig(
      pluginId,
      plugin.manifest,
      seedPluginConfigDefaults(plugin.manifest, plugin.config)
    )
  }

  const api: PluginConfigAPI = {
    get: <T = unknown>(key: string): T | undefined => liveConfig()[key] as T | undefined,

    getOrDefault: <T = unknown>(key: string, fallback: T): T => {
      const value = liveConfig()[key]
      return value === undefined ? fallback : (value as T)
    },

    getAll: (): Record<string, unknown> => ({ ...liveConfig() }),

    update: async (key: string, value: unknown): Promise<void> => {
      const plugin = usePluginStore.getState().plugins[pluginId]
      const merged = { ...(plugin?.config ?? {}), [key]: value }
      const schema = plugin?.manifest.configSchema
      const result = validatePluginConfig(merged, schema)
      // Only the changed key blocks the write — a missing *unrelated* required
      // field must not prevent updating this key.
      const keyErrors = result.errors.filter(
        (e) => e.field === key || e.field.startsWith(`${key}.`) || e.field.startsWith(`${key}[`)
      )
      if (keyErrors.length > 0) {
        throw new Error(
          `Invalid config for "${key}": ${keyErrors.map((e) => e.message).join("; ")}`
        )
      }
      await applyPluginConfig(pluginId, merged, manager)
    },

    onChange: (listener: (config: Record<string, unknown>) => void): (() => void) => {
      let set = listeners.get(pluginId)
      if (!set) {
        set = new Set()
        listeners.set(pluginId, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      get: "settings:read",
      getOrDefault: "settings:read",
      getAll: "settings:read",
      onChange: "settings:read",
      update: "settings:write",
    },
    {
      consentExempt: ["get", "getOrDefault", "getAll", "onChange"],
    }
  )
}
