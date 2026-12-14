import presetsModule from "./module"
import { builtInSeeds } from "./seed"

describe("presets module manifest", () => {
  it("declares the presets kernel member", () => {
    expect(presetsModule).toMatchObject({ id: "presets", kind: "kernel", stage: "kernel" })
  })

  it("contributes the built-in presets' seed to the data layer", async () => {
    expect((await presetsModule.builtinSeeds!.load()).builtInSeeds).toBe(builtInSeeds)
  })
})
