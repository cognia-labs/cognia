import {
  BUILT_IN_PRESETS,
  distributeEntries,
  findEnabledMapping,
  getBuiltInPreset,
  makeTelemetrySnapshot,
} from "./index"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"

const fast: ModelMapping = {
  id: "fast",
  alias: "fast",
  providers: [{ providerId: "groq", modelId: "llama" }],
  distribution: "priority",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
}

describe("provider-routing package barrel", () => {
  it("re-exports alias resolution helpers", () => {
    const mapping = findEnabledMapping("Fast", [fast])!
    expect(mapping).toBe(fast)
    expect(distributeEntries(mapping, mapping.providers)).toEqual(fast.providers)
  })

  it("re-exports presets and strategy telemetry helpers", () => {
    expect(BUILT_IN_PRESETS.map((preset) => preset.builtInId)).toEqual([
      "budget",
      "performance",
      "reliability",
    ])
    expect(getBuiltInPreset("budget")?.strategy).toBe("cost")
    const snapshot = makeTelemetrySnapshot({
      getHealthMetrics: () => undefined,
      getPricing: () => undefined,
    })
    expect(snapshot.getInFlight("openai")).toBe(0)
  })
})
