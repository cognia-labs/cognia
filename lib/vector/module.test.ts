import vectorModule from "./module"

describe("the vector manifest", () => {
  it("offers the agent no tools since the vector_* tools were removed (ADR-0115 §12)", () => {
    expect("tools" in vectorModule).toBe(false)
  })

  it("exposes the runtime adapters the hosts install at boot and the store ctx.vector reads", () => {
    expect(vectorModule.api).toEqual([
      "lib/vector/runtime-adapters.ts",
      "stores/vector/vector-store.ts",
    ])
  })

  it("claims no settings key", () => {
    expect("settings" in vectorModule).toBe(false)
  })
})
