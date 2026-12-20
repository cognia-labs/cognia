import { defineAmbientEffect } from "./define-ambient-effect"

describe("defineAmbientEffect", () => {
  it("returns the exact declarative ambient effect contribution", () => {
    const def = defineAmbientEffect({
      id: "winter-snow",
      name: "Winter Snowfall",
      preset: "snowfall",
      shape: "flake",
      intensity: 0.9,
      centerColumnCalm: 0.6,
    })
    expect(def.id).toBe("winter-snow")
    expect(def.preset).toBe("snowfall")
    expect(def.centerColumnCalm).toBe(0.6)
  })
})
