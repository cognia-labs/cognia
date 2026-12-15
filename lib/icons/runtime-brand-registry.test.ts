import {
  __resetRuntimeBrandsForTesting,
  getRuntimeBrand,
  getRuntimeBrandColor,
  getRuntimeBrandsVersion,
  hasRuntimeBrand,
  normalizeRuntimeBrandId,
  registerRuntimeBrand,
  subscribeRuntimeBrands,
  unregisterRuntimeBrand,
  unregisterRuntimeBrandsByPlugin,
} from "./runtime-brand-registry"

describe("runtime-brand-registry", () => {
  beforeEach(() => {
    __resetRuntimeBrandsForTesting()
  })

  it("normalizes ids, rejects reserved prototype keys, and tracks plugin ownership", () => {
    expect(normalizeRuntimeBrandId("  Acme_Plan One ")).toBe("acme-plan-one")
    expect(
      registerRuntimeBrand({
        id: "__proto__",
        pluginId: "evil",
        brandColor: "#ff0000",
      })
    ).toBe(false)
    expect(getRuntimeBrand("constructor")).toBeUndefined()

    const listener = jest.fn()
    const unsubscribe = subscribeRuntimeBrands(listener)
    const before = getRuntimeBrandsVersion()

    const registered = registerRuntimeBrand({
      id: "acme-plugin:pro-plan",
      pluginId: "acme-plugin",
      icon: {
        kind: "image",
        src: "/plugins/acme/assets/icon.png",
        original: "assets/icon.png",
        transport: "file",
        pluginId: "acme-plugin",
        pluginRoot: "/plugins/acme",
        entry: "assets/icon.png",
      },
      brandColor: "#123456",
    })
    expect(registered).toBe(true)
    expect(getRuntimeBrandsVersion()).toBeGreaterThan(before)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(hasRuntimeBrand("acme-plugin:pro-plan")).toBe(true)
    expect(getRuntimeBrandColor("ACME-PLUGIN:PRO-PLAN")).toBe("#123456")

    // Another plugin cannot hijack an already-claimed brand id.
    expect(
      registerRuntimeBrand({
        id: "acme-plugin:pro-plan",
        pluginId: "other-plugin",
        brandColor: "#abcdef",
      })
    ).toBe(false)
    expect(getRuntimeBrandColor("acme-plugin:pro-plan")).toBe("#123456")

    // Removing by plugin cleans up all owned entries and notifies subscribers.
    expect(unregisterRuntimeBrandsByPlugin("acme-plugin")).toBe(1)
    expect(hasRuntimeBrand("acme-plugin:pro-plan")).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it("treats fallback-only icons as not having a renderable runtime brand", () => {
    registerRuntimeBrand({
      id: "acme:broken",
      pluginId: "acme",
      icon: { kind: "fallback", reason: "missing", original: "assets/missing.png" },
    })
    expect(hasRuntimeBrand("acme:broken")).toBe(false)
    expect(unregisterRuntimeBrand("acme:broken")).toBe(true)
  })
})
