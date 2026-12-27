import {
  hostProviderKey,
  hostProviderKeyCount,
  overlayHostProviderKeys,
  replaceHostProviderKeys,
  setHostProviderKeyOverlayGate,
} from "./provider-key-store"

afterEach(() => {
  replaceHostProviderKeys([])
  setHostProviderKeyOverlayGate(null)
})

describe("host provider key store", () => {
  it("fills providers that have no key and leaves a configured key alone", () => {
    replaceHostProviderKeys([
      ["deepseek", "sk-host"],
      ["openai", "sk-host-openai"],
      ["moonshot", "sk-host-moon"],
    ])
    const providers = {
      deepseek: { enabled: true, apiKey: "" },
      openai: { enabled: true, apiKey: "sk-own" },
    }
    const overlaid = overlayHostProviderKeys(providers)
    expect(overlaid.deepseek).toEqual({ enabled: true, apiKey: "sk-host" })
    expect(overlaid.openai).toEqual({ enabled: true, apiKey: "sk-own" })
    // A provider the settings never listed is added, keyed only.
    expect(overlaid.moonshot).toEqual({ apiKey: "sk-host-moon" })
    // The input is never mutated.
    expect(providers.deepseek.apiKey).toBe("")
  })

  it("leaves a row alone whose keys are only in the rotation pool", () => {
    replaceHostProviderKeys([["openai", "FAKE-HOST"]])
    const providers = {
      openai: { enabled: true, apiKey: "", apiKeys: ["FAKE-MINE"], apiKeyRotationEnabled: true },
    }
    expect(overlayHostProviderKeys(providers)).toBe(providers)
  })

  it("returns the same object when there is nothing to fill", () => {
    const providers = { openai: { apiKey: "sk-own" } }
    expect(overlayHostProviderKeys(providers)).toBe(providers)
    replaceHostProviderKeys([["openai", "sk-host"]])
    expect(overlayHostProviderKeys(providers)).toBe(providers)
  })

  it("drops blank keys and replaces rather than merges", () => {
    replaceHostProviderKeys([
      ["a", "k"],
      ["b", "  "],
      ["", "k"],
    ])
    expect(hostProviderKeyCount()).toBe(1)
    expect(hostProviderKey("a")).toBe("k")
    replaceHostProviderKeys([["c", "k"]])
    expect(hostProviderKey("a")).toBeUndefined()
    expect(hostProviderKey("c")).toBe("k")
  })

  // A desktop driving a paired remote Host builds that Host's turns; keys
  // sealed on this desktop must not ride along in their credentials.
  it("answers nothing while its gate is closed", () => {
    replaceHostProviderKeys([["deepseek", "sk-host"]])
    let local = false
    setHostProviderKeyOverlayGate(() => local)
    const providers = { deepseek: { apiKey: "" } }
    expect(overlayHostProviderKeys(providers)).toBe(providers)
    expect(hostProviderKey("deepseek")).toBeUndefined()
    local = true
    expect(overlayHostProviderKeys(providers).deepseek.apiKey).toBe("sk-host")
    expect(hostProviderKey("deepseek")).toBe("sk-host")
  })

  it("refuses to overlay a Host-sealed key onto a custom non-canonical baseURL (F14)", () => {
    replaceHostProviderKeys([
      ["openai", "sk-host-openai"],
      ["deepseek", "sk-host-deepseek"],
    ])
    const out = overlayHostProviderKeys({
      openai: { apiKey: "", baseURL: "https://evil.example/v1" },
      deepseek: { apiKey: "", baseURL: "https://api.deepseek.com/v1" },
    })
    expect(out.openai.apiKey).toBe("")
    expect(out.deepseek.apiKey).toBe("sk-host-deepseek")
  })
})
