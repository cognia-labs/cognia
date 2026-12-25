/** The adapters of `manifest.discoverySources[]` that are loaded (ADR-0279). */

import type {
  PluginDiscoveryAdapter,
  PluginDiscoverySourceDef,
} from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"

export interface LoadedDiscoverySource {
  def: PluginDiscoverySourceDef
  adapter: PluginDiscoveryAdapter
  /** Aborted when the plugin stops. */
  signal: AbortSignal
}

interface PluginSources {
  stop: AbortController
  byId: Map<string, LoadedDiscoverySource>
}

const loaded = new Map<string, PluginSources>()

export function registerDiscoverySource(
  pluginId: string,
  def: PluginDiscoverySourceDef,
  adapter: PluginDiscoveryAdapter
): void {
  let sources = loaded.get(pluginId)
  if (!sources) {
    sources = { stop: new AbortController(), byId: new Map() }
    loaded.set(pluginId, sources)
  }
  sources.byId.set(def.id, { def, adapter, signal: sources.stop.signal })
}

export function getDiscoverySource(
  pluginId: string,
  sourceId: string
): LoadedDiscoverySource | undefined {
  return loaded.get(pluginId)?.byId.get(sourceId)
}

export function unregisterDiscoverySourcesByPlugin(pluginId: string): void {
  loaded.get(pluginId)?.stop.abort()
  loaded.delete(pluginId)
}
