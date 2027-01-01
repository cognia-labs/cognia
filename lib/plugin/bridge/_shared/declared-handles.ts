import { loggers } from "@/lib/plugin/core/logger"

/**
 * What a manifest bridge registered for each plugin. `activate()` runs before
 * the bridges, so a bridge that clears everything the plugin has in a registry
 * drops what the plugin registered there at runtime. A bridge ends its own
 * handles instead, and leaves the full clear to the plugin's disable.
 */
export function createDeclaredHandles(bridge: string) {
  const byPlugin = new Map<string, Array<() => void>>()
  return {
    add(pluginId: string, end: () => void): void {
      const handles = byPlugin.get(pluginId)
      if (handles) handles.push(end)
      else byPlugin.set(pluginId, [end])
    },
    endAll(pluginId: string): void {
      const handles = byPlugin.get(pluginId) ?? []
      byPlugin.delete(pluginId)
      for (const end of handles) {
        try {
          end()
        } catch (error) {
          loggers.manager.warn(`[${bridge}] unregister threw for ${pluginId}`, error)
        }
      }
    },
  }
}
