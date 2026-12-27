import {
  isVendorEndpoint,
  rowAtAddress,
  sameEndpointOrigin,
  sameProviderServer,
} from "./endpoint-origin"

describe("sameEndpointOrigin", () => {
  it.each([
    ["https://api.test/v1", "https://api.test/other", true],
    ["https://API.test/v1", "https://api.test:443", true],
    [" https://api.test ", "https://api.test/", true],
    ["https://api.test/v1", "http://api.test/v1", false],
    ["https://api.test/v1", "https://api.test:8443/v1", false],
    ["https://api.test/v1", "https://api.test.evil.example/v1", false],
    ["https://api.test/v1", "https://user:pass@api.test/v1", false],
  ])("%s and %s: %s", (left, right, same) => {
    expect(sameEndpointOrigin(left, right)).toBe(same)
    expect(sameEndpointOrigin(right, left)).toBe(same)
  })

  it("never matches an address that is missing or cannot be read", () => {
    expect(sameEndpointOrigin(undefined, undefined)).toBe(false)
    expect(sameEndpointOrigin("", "")).toBe(false)
    expect(sameEndpointOrigin("not an address", "not an address")).toBe(false)
    expect(sameEndpointOrigin("file:///key", "file:///key")).toBe(false)
  })
})

describe("isVendorEndpoint", () => {
  it("accepts a row that names no address", () => {
    expect(isVendorEndpoint("openai", undefined)).toBe(true)
    expect(isVendorEndpoint("deepseek", "  ")).toBe(true)
  })

  it.each([
    // Providers whose SDK, not the catalog, knows the address.
    ["openai", "https://api.openai.com/v1", true],
    ["openai", "http://api.openai.com/v1", false],
    ["openai", "https://relay.example/v1", false],
    ["anthropic", "https://api.anthropic.com", true],
    ["anthropic", "https://relay.example", false],
    // Providers the catalog ships an address for.
    ["deepseek", "https://api.deepseek.com/anthropic", true],
    ["deepseek", "https://relay.example/v1", false],
    ["ollama", "http://localhost:11434/v1", true],
    ["ollama", "http://gpu-box.test:11434/v1", false],
    ["a-custom-provider", "https://relay.example/v1", false],
  ])("%s at %s: %s", (providerId, baseURL, vendor) => {
    expect(isVendorEndpoint(providerId, baseURL)).toBe(vendor)
  })
})

describe("sameProviderServer", () => {
  it.each([
    ["openai", undefined, "https://api.openai.com/v1", true],
    ["openai", "https://relay.test/v1", "https://relay.test/other", true],
    ["openai", undefined, "https://relay.test/v1", false],
    ["openai", "https://relay.test/v1", "", false],
    // An address with credentials of its own is still the same as itself.
    ["openai", "https://user:pass@relay.test/v1", "https://user:pass@relay.test/v1", true],
    ["openai", "https://user:pass@relay.test/v1", "https://relay.test/v1", false],
  ])("%s at %s and %s: %s", (providerId, left, right, same) => {
    expect(sameProviderServer(providerId, left, right)).toBe(same)
    expect(sameProviderServer(providerId, right, left)).toBe(same)
  })
})

describe("rowAtAddress", () => {
  const relay = {
    apiKey: "FAKE-1",
    apiKeys: ["FAKE-1", "FAKE-2"],
    apiKeyRotationEnabled: true,
    oauthRefreshToken: "FAKE-REFRESH",
    baseURL: "https://relay.test/v1",
    customHeaders: { "X-Relay": "FAKE" },
    apiProtocol: "anthropic" as const,
    defaultModel: "gpt-5",
  }

  it("takes a row to another server without anything entered for the old one", () => {
    for (const [baseURL, stored] of [
      ["", ""],
      ["https://api.openai.com/v1", "https://api.openai.com/v1"],
      [" https://other.test/v1 ", "https://other.test/v1"],
    ]) {
      const row = { ...relay, ...rowAtAddress("openai", relay, baseURL) }
      expect(row).toEqual({ baseURL: stored, defaultModel: "gpt-5" })
      expect(JSON.stringify(row)).not.toContain("FAKE")
    }
    // The other way round as well: the vendor's key stays off a relay.
    expect(rowAtAddress("openai", { apiKey: "FAKE" }, "https://relay.test")).toHaveProperty(
      "apiKey",
      undefined
    )
  })

  it("changes only the address on the same server", () => {
    expect(rowAtAddress("openai", relay, "https://relay.test/v2")).toEqual({
      baseURL: "https://relay.test/v2",
    })
    expect(rowAtAddress("openai", { apiKey: "FAKE" }, "https://api.openai.com/v1")).toEqual({
      baseURL: "https://api.openai.com/v1",
    })
    expect(rowAtAddress("openai", undefined, "")).toEqual({ baseURL: "" })
  })
})
