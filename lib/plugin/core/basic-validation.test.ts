import { isValidPluginId, isValidPluginVersion, validatePluginConfig } from "./basic-validation"

describe("lib/plugin/core/basic-validation re-export", () => {
  it("re-exports lightweight plugin validators", () => {
    expect(isValidPluginId("my-plugin")).toBe(true)
    expect(isValidPluginVersion("1.0.0")).toBe(true)
    expect(validatePluginConfig({}, undefined).valid).toBe(true)
  })
})
