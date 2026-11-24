import vectorModule from "./module"

describe("the vector manifest", () => {
  it("offers the agent no tools since the vector_* tools were removed (ADR-0115 §12)", () => {
    expect("tools" in vectorModule).toBe(false)
  })

  it("exposes only the runtime adapters the hosts install at boot", () => {
    expect(vectorModule.api).toEqual(["lib/vector/runtime-adapters.ts"])
  })

  it("claims no settings key", () => {
    expect("settings" in vectorModule).toBe(false)
  })
})
