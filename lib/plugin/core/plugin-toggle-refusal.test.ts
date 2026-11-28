import {
  PLUGIN_TOGGLE_REFUSAL_SENTINELS,
  PluginToggleRefusal,
  type PluginToggleRefusalCode,
} from "./plugin-toggle-refusal"

describe("PluginToggleRefusal", () => {
  it.each<[PluginToggleRefusalCode, string]>([
    ["plugin_manager_unavailable", "[PLUGIN_MANAGER_UNAVAILABLE]"],
    ["plugin_not_found", "[PLUGIN_NOT_FOUND]"],
    ["plugin_startup_held", "[PLUGIN_STARTUP_HELD]"],
  ])("prefixes %s with the sentinel the RPC layer matches", (code, sentinel) => {
    const refusal = new PluginToggleRefusal(code, "detail text")
    expect(refusal).toBeInstanceOf(Error)
    expect(refusal.name).toBe("PluginToggleRefusal")
    expect(refusal.code).toBe(code)
    expect(refusal.detail).toBe("detail text")
    expect(refusal.message).toBe(`${sentinel} detail text`)
  })

  it("keeps the sentinels the Rust mapping strips (crates/cognia-companion-rpc/src/rpc/recovery.rs)", () => {
    expect(PLUGIN_TOGGLE_REFUSAL_SENTINELS).toEqual({
      plugin_manager_unavailable: "[PLUGIN_MANAGER_UNAVAILABLE]",
      plugin_not_found: "[PLUGIN_NOT_FOUND]",
      plugin_startup_held: "[PLUGIN_STARTUP_HELD]",
    })
  })
})
