import * as utils from "./index"

describe("lib/plugin/utils re-exports", () => {
  test("exposes the documented public surface", () => {
    const expected = [
      "pluginLearningEngine",
      "getPluginRecommendations",
      "PluginI18nLoader",
      "getPluginI18nLoader",
      "resetPluginI18nLoader",
    ] as const

    for (const name of expected) {
      expect(utils).toHaveProperty(name)
      expect((utils as Record<string, unknown>)[name]).toBeDefined()
    }

    for (const removed of [
      "PLUGIN_TEMPLATES",
      "scaffoldPlugin",
      "scaffoldPluginChecked",
      // The unread localStorage analytics store and everything only it fed.
      "pluginAnalyticsStore",
      "pluginHealthMonitor",
      "initializeAnalytics",
      "trackPluginEvent",
      "getPluginInsights",
      "getPluginHealth",
    ]) {
      expect(utils).not.toHaveProperty(removed)
    }
  })
})
