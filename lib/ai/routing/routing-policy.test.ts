import type { AppSettings } from "@cognia/agent-config-types"
import type { UserProviderSettings } from "@cognia/provider-types/provider"
import { routingPolicy } from "./routing-policy"

const row = (providerId: string, over: Partial<UserProviderSettings> = {}) =>
  ({ providerId, enabled: true, defaultModel: "", ...over }) as UserProviderSettings

const providerSettings = {
  groq: row("groq", { defaultModel: "groq-default", enabledModels: ["groq-default"] }),
  openai: row("openai", { defaultModel: "openai-default", enabledModels: ["openai-default"] }),
}

const settings = (over: Partial<AppSettings>) => ({ providerSettings, ...over }) as AppSettings

const fallback = (over: Partial<AppSettings>) => routingPolicy(settings(over)).autoFallback

const auto = (over: Partial<NonNullable<AppSettings["autoRouting"]>>) =>
  ({ enabled: true, ...over }) as NonNullable<AppSettings["autoRouting"]>

describe("routingPolicy", () => {
  it("carries the user's routing settings into the request", () => {
    const thresholds = { balanced: 0.2, powerful: 0.8 }
    const dataPolicy = { locality: "local-only" as const }
    const categoryAliases = { coding: "code-tier" }
    const judge = { enabled: true, uncertaintyBand: 0.1 }
    expect(
      routingPolicy(
        settings({
          routingConfig: { strategy: "cost" } as AppSettings["routingConfig"],
          autoRouting: auto({
            candidateAliases: ["cheap", "strong"],
            categoryAliases,
            thresholds,
            dataPolicy,
            preferredProviders: ["groq"],
            excludedProviders: ["openai"],
            maxCostPerRequest: 25,
            judge,
          }),
        })
      )
    ).toMatchObject({
      strategy: "cost",
      candidateAliases: ["cheap", "strong"],
      categoryAliases,
      thresholds,
      dataPolicy,
      providerPreference: { preferred: ["groq"], excluded: ["openai"] },
      // Stored in cents, asked for in USD.
      maxCostPerRequestUsd: 0.25,
      judge,
    })
  })

  it("names no policy the user has not set", () => {
    expect(routingPolicy(settings({}))).toEqual({
      strategy: undefined,
      candidateAliases: undefined,
      categoryAliases: undefined,
      thresholds: undefined,
      dataPolicy: undefined,
      providerPreference: { preferred: undefined, excluded: undefined },
      maxCostPerRequestUsd: undefined,
      judge: undefined,
      autoFallback: { alias: undefined, entries: [] },
    })
  })

  it("falls back to the chosen tier, then the chosen provider, then the app default", () => {
    expect(
      fallback({
        defaultProvider: "openai",
        defaultModel: "gpt-4o",
        autoRouting: auto({ fallbackTier: "balanced", fallbackProvider: "groq" }),
      })
    ).toEqual({
      alias: "balanced",
      entries: [
        { providerId: "groq", modelId: "groq-default" },
        { providerId: "openai", modelId: "gpt-4o" },
      ],
    })
  })

  it("uses the default provider's own model when no default model is saved", () => {
    expect(fallback({ defaultProvider: "openai" })?.entries).toEqual([
      { providerId: "openai", modelId: "openai-default" },
    ])
  })

  it.each(["auto", "Fast"])("never sends the default %s itself as a model", (defaultModel) => {
    expect(
      fallback({
        defaultProvider: "openai",
        defaultModel,
        modelMappings: [{ alias: "fast", enabled: true }] as AppSettings["modelMappings"],
      })?.entries
    ).toEqual([{ providerId: "openai", modelId: "openai-default" }])
  })

  it("leaves out a provider nobody saved, one without a model and an agent's own default", () => {
    expect(fallback({ defaultModel: "gpt-4o" })?.entries).toEqual([])
    expect(fallback({ defaultProvider: "removed-custom" })?.entries).toEqual([])
    expect(
      fallback({ defaultProvider: "cognia:external-agent:codex", defaultModel: "gpt-5-codex" })
        ?.entries
    ).toEqual([])
  })
})
