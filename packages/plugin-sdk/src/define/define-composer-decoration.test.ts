import { defineComposerDecoration } from "./define-composer-decoration"

describe("defineComposerDecoration", () => {
  it("returns the exact declarative composer decoration contribution", () => {
    const def = defineComposerDecoration({
      id: "frost",
      name: "Glacier Frost",
      topRimCap: {
        light: "assets/cap-light.svg",
        dark: "assets/cap-dark.svg",
        heightPx: 16,
        scaleWithContext: true,
      },
      localParticles: {
        preset: "snow",
        intensity: 1,
        allowHoverHide: true,
      },
    })
    expect(def.id).toBe("frost")
    expect(def.topRimCap?.scaleWithContext).toBe(true)
    expect(def.localParticles?.preset).toBe("snow")
  })
})
