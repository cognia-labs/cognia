/**
 * How plugin selection actions are described outside the plugin registry: to
 * the toolbar window, which has no registry of its own, and in Settings.
 */

import { lookupPluginMessage } from "@/lib/i18n/plugin-i18n-registry"
import type { QuickActionEntry } from "@/lib/plugin/registries/quick-action-registry"
import { usePluginStore } from "@/stores/plugin-runtime"

import type { SelectionHostActionDescriptor } from "./action-layout"

/** The action's title in the user's language, falling back to its literal one. */
export function pluginActionTitle(entry: QuickActionEntry, locale: string): string {
  return (
    (entry.labelKey && lookupPluginMessage(locale, `plugin.${entry.pluginId}.${entry.labelKey}`)) ||
    entry.title
  )
}

/** The name the user installed the plugin under. */
export function pluginDisplayName(pluginId: string): string {
  return usePluginStore.getState().plugins[pluginId]?.manifest?.name ?? pluginId
}

/** Everything the toolbar needs to offer these actions and to decide which fit a selection. */
export function describePluginActions(
  entries: readonly QuickActionEntry[],
  locale: string
): SelectionHostActionDescriptor[] {
  return entries.flatMap((entry) =>
    entry.selection
      ? [
          {
            ...entry.selection,
            id: entry.fullId,
            title: pluginActionTitle(entry, locale),
            attribution: pluginDisplayName(entry.pluginId),
            ...(entry.icon ? { icon: entry.icon } : {}),
            ...(entry.accelerator ? { accelerator: entry.accelerator } : {}),
          },
        ]
      : []
  )
}
