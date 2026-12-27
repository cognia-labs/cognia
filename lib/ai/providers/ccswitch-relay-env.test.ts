import type { AppSettings } from "@cognia/agent-config-types"

import {
  anthropicHostConnection,
  ccswitchApiKeyEnv,
  isCcswitchRelayReplaced,
  withoutCcswitchRelay,
} from "./ccswitch-relay-env"

const anthropic = (row: object): Pick<AppSettings, "providerSettings"> => ({
  providerSettings: {
    anthropic: { providerId: "anthropic", enabled: true, defaultModel: "", ...row },
  },
})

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
            baseURL: "http://127.0.0.1:18994/a",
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

  it("leaves out headers a row holds for another address", () => {
    expect(
      ccswitchApiKeyEnv({
        activeProviderId: "ccswitch:claude:relay",
        apiKey: "FAKE-RELAY",
        apiBaseUrl: "https://relay.example",
        ...anthropic({ baseURL: "https://corp.example", customHeaders: { "X-Corp": "FAKE" } }),
      })
    ).toEqual({
      ANTHROPIC_API_KEY: "FAKE-RELAY",
      ANTHROPIC_BASE_URL: "https://relay.example",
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

describe("anthropicHostConnection", () => {
  const row = {
    apiKey: "FAKE-ROW",
    baseURL: "https://corp.example/v1",
    customHeaders: { "X-Corp": "one" },
  }

  it("is the active relay, else the row, each with its own address and headers", () => {
    expect(anthropicHostConnection(anthropic(row))).toEqual(row)
    expect(
      anthropicHostConnection({
        ...anthropic(row),
        activeProviderId: "ccswitch:claude:relay",
        apiKey: "FAKE-RELAY",
        apiBaseUrl: "https://relay.example",
      })
    ).toEqual({
      apiKey: "FAKE-RELAY",
      baseURL: "https://relay.example",
      customHeaders: undefined,
    })
  })

  it("never takes a top-level key no relay stored", () => {
    expect(anthropicHostConnection({ apiKey: "FAKE-OLD" })).toBeNull()
    expect(anthropicHostConnection({ apiKey: "FAKE-OLD", ...anthropic(row) })).toEqual(row)
  })

  it("does not move with a rotating pool", () => {
    const pooled = { apiKeys: ["FAKE-1", "FAKE-2"], apiKeyRotationEnabled: true }
    for (const currentKeyIndex of [0, 1]) {
      expect(anthropicHostConnection(anthropic({ ...pooled, currentKeyIndex }))?.apiKey).toBe(
        "FAKE-1"
      )
    }
  })

  it("is nothing for a row that is off", () => {
    expect(anthropicHostConnection(anthropic({ ...row, enabled: false }))).toBeNull()
  })
})

it("clears the whole relay, and writes nothing when none is stored", () => {
  expect(withoutCcswitchRelay({ apiKey: "FAKE-OLD" })).toEqual({
    activeProviderId: undefined,
    apiKey: undefined,
    apiBaseUrl: undefined,
  })
  expect(withoutCcswitchRelay(anthropic({ apiKey: "FAKE-ROW" }))).toBeNull()
})

describe("isCcswitchRelayReplaced", () => {
  const relay = {
    activeProviderId: "ccswitch:claude:relay",
    apiKey: "FAKE-RELAY",
    apiBaseUrl: "https://relay.example",
  }
  const row = { apiKey: relay.apiKey, baseURL: relay.apiBaseUrl }

  it.each([
    ["the row the switch wrote", { ...relay, ...anthropic(row) }, false],
    ["a row with another key", { ...relay, ...anthropic({ ...row, apiKey: "FAKE-OWN" }) }, true],
    [
      "a row at another address",
      { ...relay, ...anthropic({ ...row, baseURL: "https://own.example" }) },
      true,
    ],
    ["a row back at Anthropic", { ...relay, ...anthropic({ apiKey: "FAKE-OWN" }) }, true],
    ["a row without a connection of its own", { ...relay, ...anthropic({}) }, false],
    ["no relay", { ...anthropic({ apiKey: "FAKE-OWN" }) }, false],
  ])("%s", (_name, settings, replaced) => {
    expect(isCcswitchRelayReplaced(settings)).toBe(replaced)
  })
})
