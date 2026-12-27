import { createOverlayRegistry } from "./overlay-registry"

describe("provider overlays", () => {
  it("replaces entries from other plugins by default and returns the old owner", () => {
    const registry = createOverlayRegistry<string>()
    registry.register("wire", "first", { pluginId: "a" })

    expect(registry.register("wire", "second", { pluginId: "b" })).toEqual({
      entry: "first",
      pluginId: "a",
    })
    expect(registry.unregisterByPlugin("a")).toBe(0)
    expect(registry.get("wire")).toBe("second")
  })

  it("lets the incumbent refresh its own entry under first-wins-cross-plugin", () => {
    const registry = createOverlayRegistry<string>({ conflictPolicy: "first-wins-cross-plugin" })
    registry.register("wire", "first", { pluginId: "a" })
    registry.register("wire", "refresh", { pluginId: "a" })
    registry.register("wire", "rejected", { pluginId: "b" })

    expect(registry.get("wire")).toBe("refresh")
    expect(registry.unregisterByPlugin("a")).toBe(1)
    expect(registry.list()).toEqual([])
  })
})
