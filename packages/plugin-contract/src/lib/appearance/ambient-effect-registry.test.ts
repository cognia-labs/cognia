import {
  __resetAmbientEffectsForTesting,
  applyPluginAmbientEffects,
  getAmbientEffect,
  listAmbientEffects,
  resolveAmbientEffectId,
  revertPluginAmbientEffects,
  subscribeAmbientEffects,
} from "./ambient-effect-registry"
import { BUILTIN_GLACIER_AMBIENT_ID } from "../../types/appearance/seasonal"

describe("ambient-effect-registry", () => {
  beforeEach(() => {
    __resetAmbientEffectsForTesting()
  })

  it("exposes the built-in glacier-snowfall ambient effect by default", () => {
    const builtin = getAmbientEffect(BUILTIN_GLACIER_AMBIENT_ID)
    expect(builtin).toBeDefined()
    expect(builtin?.source).toBe("builtin")
    expect(builtin?.preset).toBe("snowfall")
    expect(builtin?.shape).toBe("flake")
    expect(builtin?.centerColumnCalm).toBe(0.58)
  })

  it("registers, clamps, resolves, notifies, and reverts plugin ambient effects", () => {
    const listener = jest.fn()
    const unsub = subscribeAmbientEffects(listener)

    const result = applyPluginAmbientEffects({
      pluginId: "winter-plugin",
      effects: [
        {
          id: "aurora-snow",
          name: "Aurora Snow",
          preset: "snowfall",
          shape: "flake",
          color: { light: "#38bdf8", dark: "#e0f2fe" },
          intensity: 9,
          centerColumnCalm: 2,
        },
      ],
    })

    expect(result.registered).toEqual(["plugin-winter-plugin-aurora-snow"])
    expect(result.rejected).toEqual([])
    expect(listener).toHaveBeenCalledTimes(1)

    const stored = getAmbientEffect("plugin-winter-plugin-aurora-snow")
    expect(stored?.intensity).toBe(1.5)
    expect(stored?.centerColumnCalm).toBe(1)
    expect(resolveAmbientEffectId("aurora-snow", "winter-plugin")).toBe(
      "plugin-winter-plugin-aurora-snow"
    )
    expect(listAmbientEffects().length).toBeGreaterThanOrEqual(2)

    expect(revertPluginAmbientEffects("winter-plugin")).toBe(1)
    expect(getAmbientEffect("plugin-winter-plugin-aurora-snow")).toBeUndefined()
    unsub()
  })

  it("rejects invalid presets or shapes cleanly without throwing", () => {
    const res = applyPluginAmbientEffects({
      pluginId: "bad",
      effects: [
        {
          id: "bad-preset",
          name: "Bad",
          preset: "tornado" as "snowfall",
        },
      ],
    })
    expect(res.registered).toEqual([])
    expect(res.rejected).toHaveLength(1)
  })

  it("drops unsafe CSS color values like url(...) while preserving safe hex/rgba colors", () => {
    const res = applyPluginAmbientEffects({
      pluginId: "color-guard",
      effects: [
        {
          id: "unsafe",
          name: "Unsafe Color",
          preset: "snowfall",
          color: { light: "url(https://evil.example/px.png)", dark: "#dff2ff" },
        },
      ],
    })
    expect(res.registered).toEqual(["plugin-color-guard-unsafe"])
    expect(getAmbientEffect("plugin-color-guard-unsafe")?.color).toBeUndefined()
  })
})
