import { isPluginSettingsError, PluginSettingsError } from "./plugin-settings-error"

describe("PluginSettingsError", () => {
  it("carries a stable code, the plugin, details and the cause", () => {
    const cause = new Error("keychain locked")
    const error = new PluginSettingsError("secret-store-unavailable", "p", "save failed", {
      details: { field: "apiKey" },
      cause,
    })
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("PluginSettingsError")
    expect(error.code).toBe("secret-store-unavailable")
    expect(error.pluginId).toBe("p")
    expect(error.message).toBe("save failed")
    expect(error.details).toEqual({ field: "apiKey" })
    expect(error.cause).toBe(cause)
  })

  it("omits details and cause when none are given", () => {
    const error = new PluginSettingsError("not-installed", "p", "missing")
    expect(error.details).toBeUndefined()
    expect("cause" in error).toBe(false)
  })
})

describe("isPluginSettingsError", () => {
  it("matches any settings error, or one code", () => {
    const error = new PluginSettingsError("invalid-domain", "p", "bad")
    expect(isPluginSettingsError(error)).toBe(true)
    expect(isPluginSettingsError(error, "invalid-domain")).toBe(true)
    expect(isPluginSettingsError(error, "unknown-tool")).toBe(false)
  })

  it("rejects other values", () => {
    expect(isPluginSettingsError(new Error("x"))).toBe(false)
    expect(isPluginSettingsError({ code: "invalid-domain" })).toBe(false)
    expect(isPluginSettingsError(null)).toBe(false)
  })
})
