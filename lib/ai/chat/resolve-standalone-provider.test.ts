import type { AppSettings } from "@cognia/agent-config-types"

import { resolveStandaloneProvider } from "./resolve-standalone-provider"

type Slice = Pick<AppSettings, "providerSettings" | "customProviders">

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
      },
    } as unknown as Slice
    expect(resolveStandaloneProvider(settings, "bedrock")).not.toMatchObject({ kind: "resolved" })
  })

  it("resolves the named provider and never another one", () => {
    const settings = {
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

  it("tolerates settings that have not loaded", () => {
    expect(resolveStandaloneProvider(null, "openai").kind).toBe("unresolved")
    expect(resolveStandaloneProvider(undefined, "openai").kind).toBe("unresolved")
  })
})
