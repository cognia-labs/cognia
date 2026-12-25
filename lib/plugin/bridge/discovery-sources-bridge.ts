/**
 * Loads `manifest.discoverySources[]` (ADR-0279) into
 * `lib/plugin/discovery/registry.ts`.
 *
 * Each entry names a `(ctx) => PluginDiscoveryAdapter` factory. It gets the
 * plugin's own `ctx`, so an adapter reaches what the plugin may reach and no
 * more. One entry that cannot load does not stop the others.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  PluginDiscoveryAdapter,
  PluginDiscoveryAdapterFactory,
} from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"
import { resolvePluginPath } from "@/lib/plugin/core/plugin-path"
import { loggers } from "@/lib/plugin/core/logger"
import {
  registerDiscoverySource,
  unregisterDiscoverySourcesByPlugin,
} from "@/lib/plugin/discovery/registry"

type AdapterContext = Parameters<PluginDiscoveryAdapterFactory>[0]

export async function registerDiscoverySourcesForPlugin(
  manifest: PluginManifest,
  installRoot: string,
  options: {
    importer: (entry: string) => Promise<Record<string, unknown>>
    context: AdapterContext | undefined
  }
): Promise<{ registered: number; errors: { sourceId: string; message: string }[] }> {
  const pluginId = manifest.id
  // An enable after an update replaces what is there.
  unregisterDiscoverySourcesByPlugin(pluginId)
  const errors: { sourceId: string; message: string }[] = []
  let registered = 0
  for (const def of manifest.discoverySources ?? []) {
    try {
      if (!options.context) throw new Error("the plugin has no context")
      if (!def.entry || !def.export) throw new Error("entry and export are required")
      const exported = (await options.importer(resolvePluginPath(installRoot, def.entry)))[
        def.export
      ]
      if (typeof exported !== "function") {
        throw new Error(`entry "${def.entry}" does not export a factory named "${def.export}"`)
      }
      const adapter: PluginDiscoveryAdapter = await (exported as PluginDiscoveryAdapterFactory)(
        options.context
      )
      if (typeof adapter?.read !== "function") {
        throw new Error(`factory "${def.export}" did not return an adapter with a read method`)
      }
      registerDiscoverySource(pluginId, def, adapter)
      registered++
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push({ sourceId: def.id, message })
      loggers.manager.error(
        `[discovery-sources-bridge] failed to load ${pluginId}:${def.id}: ${message}`
      )
    }
  }
  return { registered, errors }
}

export function unregisterDiscoverySourcesForPlugin(pluginId: string): void {
  unregisterDiscoverySourcesByPlugin(pluginId)
}
