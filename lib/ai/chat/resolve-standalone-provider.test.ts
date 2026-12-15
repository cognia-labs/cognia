import type { AppSettings } from "@cognia/agent-config-types"

import { resolveStandaloneProvider } from "./resolve-standalone-provider"

type Slice = Pick<AppSettings, "defaultProvider" | "providerSettings" | "customProviders">

describe("resolveStandaloneProvider", () => {
  it("validates the selected account without mixing in manual endpoint credentials", () => {
    const settings = {
      providerSettings: {
        openai: { enabled: true, customHeaders: { "X-Manual": "private" } },
      },
    } as unknown as Slice
    const account = { apiKey: "selected", baseURL: "https://selected.example/v1" }
    const resolved = resolveStandaloneProvider(settings, "openai", account)
    expect(resolved).toMatchObject({ kind: "resolved", ...account })
    expect(resolved).not.toHaveProperty("headers")
    expect(
      resolveStandaloneProvider(
        {
          ...settings,
          providerSettings: { openai: { enabled: false } },
        } as unknown as Slice,
        "openai",
        account
      )
    ).toMatchObject({ nextAction: "enable_provider" })
  })

  it("does not offer a native Host-only authentication chain to the browser", () => {
    const settings = {
      providerSettings: {
        bedrock: {
          enabled: true,
          apiProtocol: "bedrock",
          bedrock: { authMode: "default-chain", region: "us-east-1" },
        },
        openai: { enabled: true, apiKey: "byok" },
      },
    } as unknown as Slice
    expect(resolveStandaloneProvider(settings, "bedrock")).not.toMatchObject({ kind: "resolved" })
    expect(resolveStandaloneProvider(settings)).toMatchObject({
      kind: "resolved",
      providerId: "openai",
    })
  })

  it("resolves the configured default provider when it has a key", () => {
    const settings = {
      defaultProvider: "anthropic",
      providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
      customProviders: [],
    } as unknown as Slice
    const res = resolveStandaloneProvider(settings)
    expect(res.kind).toBe("resolved")
    if (res.kind === "resolved") {
      expect(res.providerId).toBe("anthropic")
      expect(res.apiKey).toBe("sk-ant")
    }
  })

  it("falls back to the first eligible provider when no default is set", () => {
    const settings = {
      defaultProvider: undefined,
      providerSettings: { openai: { enabled: true, apiKey: "sk-oai" } },
      customProviders: [],
    } as unknown as Slice
    const res = resolveStandaloneProvider(settings)
    expect(res.kind).toBe("resolved")
    if (res.kind === "resolved") expect(res.providerId).toBe("openai")
  })

  it("resolves an explicitly requested provider without falling back", () => {
    const settings = {
      defaultProvider: "openai",
      providerSettings: {
        openai: { enabled: true, apiKey: "sk-oai" },
        anthropic: { enabled: true, apiKey: "sk-ant" },
      },
      customProviders: [],
    } as unknown as Slice

    const requested = resolveStandaloneProvider(settings, "anthropic")
    expect(requested).toMatchObject({ kind: "resolved", providerId: "anthropic" })
    expect(resolveStandaloneProvider(settings, "missing").kind).toBe("unresolved")
  })

  it("is unresolved when no provider has a key", () => {
    const res = resolveStandaloneProvider({
      defaultProvider: undefined,
      providerSettings: {},
      customProviders: [],
    } as unknown as Slice)
    expect(res.kind).toBe("unresolved")
  })

  it("tolerates null / undefined settings", () => {
    expect(resolveStandaloneProvider(null).kind).toBe("unresolved")
    expect(resolveStandaloneProvider(undefined).kind).toBe("unresolved")
  })
})
