import { getRuntimeBrandColor } from "@/lib/icons/runtime-brand-registry"
import { registerRuntimeBrand, unregisterRuntimeBrandsByPlugin } from "./runtime-brand-registry"

it("publishes provider contributions to the same registry the icon UI observes", () => {
  const pluginId = "registry-test"
  try {
    expect(registerRuntimeBrand({ id: "Test Plan", brandColor: "#334455", pluginId })).toBe(true)
    expect(getRuntimeBrandColor("test-plan")).toBe("#334455")
  } finally {
    unregisterRuntimeBrandsByPlugin(pluginId)
  }
  expect(getRuntimeBrandColor("test-plan")).toBeUndefined()
})
