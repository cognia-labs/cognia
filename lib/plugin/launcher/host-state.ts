import { subscribePluginConfigReferences } from "@/lib/plugin/core/config-references"
import { usePluginStore } from "@/stores/plugin-runtime"
import { useSettingsStore } from "@/stores/settings"

/**
 * Hear every change to the host state a resident plugin process keeps a copy
 * of: its saved config, what the config's keychain and `$ENV:` references
 * resolve to, and the app locale.
 *
 * The stores call their listeners while they are written, and the manager
 * announces a config change only after that, so a copy refreshed from here is
 * current before any change callback of the plugin runs.
 */
export function subscribePluginHostState(pluginId: string, onChange: () => void): () => void {
  const unsubscribes = [
    usePluginStore.subscribe((state, previous) => {
      if (state.plugins[pluginId]?.config !== previous.plugins[pluginId]?.config) onChange()
    }),
    subscribePluginConfigReferences(onChange),
    useSettingsStore.subscribe((state, previous) => {
      if (state.language !== previous.language) onChange()
    }),
  ]
  return () => unsubscribes.forEach((unsubscribe) => unsubscribe())
}
