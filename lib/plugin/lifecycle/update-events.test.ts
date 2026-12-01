import { PLUGIN_UPDATES_AVAILABLE_EVENT, type PluginUpdatesAvailableDetail } from "./update-events"

describe("plugin update-events leaf contract", () => {
  it("exports the canonical updates-available event name without dragging in PluginManager", () => {
    expect(PLUGIN_UPDATES_AVAILABLE_EVENT).toBe("plugin:updates-available")
    const detail: PluginUpdatesAvailableDetail = {
      updates: [
        {
          pluginId: "demo-plugin",
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
        },
      ],
    }
    expect(detail.updates).toHaveLength(1)
  })
})
