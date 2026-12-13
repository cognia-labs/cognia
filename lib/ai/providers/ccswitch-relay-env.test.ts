import { ccswitchApiKeyEnv } from "./ccswitch-relay-env"

describe("ccswitchApiKeyEnv", () => {
  it("restores the selected relay per turn without an OAuth account", () => {
    expect(
      ccswitchApiKeyEnv({
        activeProviderId: "ccswitch:claude:native",
        apiKey: "key",
        apiBaseUrl: "http://127.0.0.1:18994/a",
        providerSettings: {
          anthropic: {
            providerId: "anthropic",
            enabled: true,
            defaultModel: "native-model",
            customHeaders: { "X-Route": "native" },
          },
        },
      })
    ).toEqual({
      ANTHROPIC_API_KEY: "key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:18994/a",
      ANTHROPIC_CUSTOM_HEADERS: "X-Route: native",
    })
  })

  it("reads a Claude Desktop relay the same way and trims what was saved", () => {
    expect(
      ccswitchApiKeyEnv({
        activeProviderId: "ccswitch:claude-desktop:relay",
        apiKey: "  key  ",
      })
    ).toEqual({
      ANTHROPIC_API_KEY: "key",
      ANTHROPIC_BASE_URL: "",
      ANTHROPIC_CUSTOM_HEADERS: "",
    })
  })

  it("does not turn another app, a manual provider or an official login into a relay", () => {
    for (const activeProviderId of ["ccswitch:codex:x", "anthropic", undefined])
      expect(ccswitchApiKeyEnv({ activeProviderId, apiKey: "key" })).toBeNull()
    expect(ccswitchApiKeyEnv({ activeProviderId: "ccswitch:claude:x" })).toBeNull()
    expect(ccswitchApiKeyEnv(null)).toBeNull()
  })
})
