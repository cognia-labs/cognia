import type { PluginUsageSummary } from "../telemetry/query"
import { getPluginRecommendations, pluginLearningEngine } from "./analytics"

jest.mock("../telemetry/query", () => ({ listPluginUsageSummaries: jest.fn() }))
jest.mock("@/lib/db/plugins", () => ({ listPlugins: jest.fn() }))

import { listPluginUsageSummaries } from "../telemetry/query"
import { listPlugins } from "@/lib/db/plugins"

function usage(pluginId: string, calls: number): PluginUsageSummary {
  return {
    pluginId,
    calls,
    failures: 0,
    byChannel: { tool: calls, api: 0, command: 0 },
    lastActiveHour: 0,
  }
}

describe("pluginLearningEngine.generateRecommendations", () => {
  it("ranks candidates by the capabilities of the plugins the person uses", () => {
    const result = pluginLearningEngine.generateRecommendations({
      usage: [usage("used-media", 1_000), usage("used-tools", 9)],
      installed: [
        { id: "used-media", capabilities: ["media", "tools"] },
        { id: "used-tools", capabilities: ["tools"] },
      ],
      enabledPlugins: ["used-media", "used-tools"],
      availablePlugins: [
        { id: "other-media", capabilities: ["media"] },
        { id: "other-tools", capabilities: ["tools"] },
        { id: "unrelated", capabilities: ["themes"] },
      ],
    })

    expect(result.map((entry) => entry.pluginId)).toEqual(["other-tools", "other-media"])
    expect(result[0]).toMatchObject({ basedOn: "capability_match", capability: "tools" })
    // log10(1 + 1009) * 10 vs log10(1 + 1000) * 10
    expect(result[0].score).toBeCloseTo(10 * Math.log10(1010))
    expect(result[1].score).toBeCloseTo(10 * Math.log10(1001))
  })

  it("never recommends an enabled plugin and ignores usage of plugins no longer installed", () => {
    const result = pluginLearningEngine.generateRecommendations({
      usage: [usage("gone", 500), usage("kept", 0)],
      installed: [{ id: "kept", capabilities: ["tools"] }],
      enabledPlugins: ["already-on"],
      availablePlugins: [
        { id: "already-on", capabilities: ["tools"] },
        { id: "candidate", capabilities: ["tools"] },
      ],
    })
    expect(result).toEqual([])
  })

  it("adds a task-context match of three or more distinct words and labels it", () => {
    const result = pluginLearningEngine.generateRecommendations({
      usage: [],
      installed: [],
      enabledPlugins: [],
      availablePlugins: [
        { id: "pdf", capabilities: ["exporters"], description: "Export invoices as PDF reports" },
        { id: "weak", capabilities: ["exporters"], description: "Export a file" },
      ],
      recentContext: "I need to export these invoices into PDF reports, the PDF reports",
    })
    expect(result).toEqual([
      { pluginId: "pdf", score: 20, basedOn: "task_context", contextMatches: 4 },
    ])
  })

  it("caps the list at the requested limit", () => {
    const result = pluginLearningEngine.generateRecommendations({
      usage: [usage("used", 10)],
      installed: [{ id: "used", capabilities: ["tools"] }],
      enabledPlugins: [],
      availablePlugins: ["a", "b", "c"].map((id) => ({ id, capabilities: ["tools"] })),
      limit: 2,
    })
    expect(result.map((entry) => entry.pluginId)).toEqual(["a", "b"])
  })
})

describe("getPluginRecommendations", () => {
  it("feeds the engine from telemetry usage and installed plugin rows", async () => {
    jest.mocked(listPluginUsageSummaries).mockResolvedValue([usage("used", 99)])
    jest.mocked(listPlugins).mockResolvedValue([{ id: "used", capabilities: ["media"] } as never])

    const result = await getPluginRecommendations({
      enabledPlugins: ["used"],
      availablePlugins: [{ id: "candidate", capabilities: ["media"] }],
      range: "7d",
    })

    expect(listPluginUsageSummaries).toHaveBeenCalledWith("7d")
    expect(result).toEqual([
      { pluginId: "candidate", score: 20, basedOn: "capability_match", capability: "media" },
    ])
  })
})
