import type { PluginUsageSummary } from "../telemetry/query"
import { OFTEN_USED_RUNS, rankPluginRecommendations } from "./analytics"

function usage(
  pluginId: string,
  channels: Partial<PluginUsageSummary["byChannel"]>
): PluginUsageSummary {
  const byChannel = { tool: 0, api: 0, command: 0, ...channels }
  return {
    pluginId,
    calls: byChannel.tool + byChannel.api + byChannel.command,
    failures: 0,
    byChannel,
    lastActiveHour: 0,
  }
}

const candidate = (id: string, capabilities: string[], source = "registry") => ({
  key: `${source}|${id}`,
  id,
  capabilities,
})

describe("rankPluginRecommendations", () => {
  it("says which capability and which used plugin a recommendation rests on", () => {
    const result = rankPluginRecommendations({
      usage: [usage("sketch", { tool: 60, command: 30 }), usage("paint", { tool: 9 })],
      installed: [
        { id: "sketch", capabilities: ["media", "media", "canvas"] },
        { id: "paint", capabilities: ["media"] },
      ],
      candidates: [
        candidate("photo", ["media", "exporters"]),
        candidate("board", ["canvas"]),
        candidate("calendar", ["scheduler"]),
      ],
    })
    expect(result).toEqual([
      // 90 + 9 runs of `media`.
      {
        key: "registry|photo",
        score: 20,
        capability: "media",
        usedPluginId: "sketch",
        usedRuns: 90,
      },
      {
        key: "registry|board",
        score: 10 * Math.log10(91),
        capability: "canvas",
        usedPluginId: "sketch",
        usedRuns: 90,
      },
    ])
  })

  it("recommends nothing with no history, too little of it, or only background calls", () => {
    const base = {
      installed: [{ id: "used", capabilities: ["tools"] }],
      candidates: [candidate("other", ["tools"])],
    }
    expect(rankPluginRecommendations({ ...base, usage: [] })).toEqual([])
    expect(
      rankPluginRecommendations({ ...base, usage: [usage("used", { tool: OFTEN_USED_RUNS - 1 })] })
    ).toEqual([])
    expect(rankPluginRecommendations({ ...base, usage: [usage("used", { api: 5000 })] })).toEqual(
      []
    )
    expect(
      rankPluginRecommendations({ ...base, usage: [usage("used", { command: OFTEN_USED_RUNS })] })
    ).toHaveLength(1)
  })

  it("leaves out installed ids from any source, and usage of plugins that are gone", () => {
    expect(
      rankPluginRecommendations({
        usage: [usage("kept", { tool: 50 }), usage("gone", { tool: 500 })],
        installed: [
          { id: "kept", capabilities: ["tools"] },
          { id: "off", capabilities: [] },
        ],
        candidates: [
          candidate("off", ["tools"]),
          candidate("off", ["tools"], "github:acme/store"),
          candidate("themes", ["themes"]),
        ],
      })
    ).toEqual([])
  })

  it("orders ties the same way whatever order the input came in", () => {
    const input = {
      usage: [usage("b-used", { tool: 10 }), usage("a-used", { tool: 10 })],
      installed: [
        { id: "b-used", capabilities: ["tools", "media"] },
        { id: "a-used", capabilities: ["media", "tools"] },
      ],
      candidates: [
        candidate("y", ["tools", "media"]),
        candidate("x", ["media", "tools"], "github:acme/store"),
        candidate("x", ["tools", "media"]),
      ],
    }
    const forward = rankPluginRecommendations(input)
    const backward = rankPluginRecommendations({
      usage: [...input.usage].reverse(),
      installed: [...input.installed].reverse(),
      candidates: [...input.candidates].reverse(),
    })
    expect(backward).toEqual(forward)
    expect(forward.map(({ key }) => key)).toEqual([
      "github:acme/store|x",
      "registry|x",
      "registry|y",
    ])
    expect(forward[0]).toMatchObject({ capability: "media", usedPluginId: "a-used" })
  })
})
