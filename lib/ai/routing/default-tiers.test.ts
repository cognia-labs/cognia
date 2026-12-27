import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "@cognia/provider-routing/runtime-adapters"
import type { ProviderReadiness } from "@cognia/provider-routing/provider-state"
import type { UserProviderSettings } from "@cognia/provider-types/provider"
import { aliasesFollowHost } from "./alias-authority"
import { currentTierMappings } from "./default-tiers"

jest.mock("./alias-authority", () => ({ aliasesFollowHost: jest.fn(() => false) }))

const row = (providerId: string, over: Partial<UserProviderSettings> = {}) =>
  ({ providerId, enabled: true, defaultModel: "", ...over }) as UserProviderSettings

const readiness = (answers: Record<string, ProviderReadiness>) =>
  setProviderRoutingRuntimeAdapters({
    getProviderReadiness: (providerId) => answers[providerId] ?? "needs_setup",
  })

afterEach(resetProviderRoutingRuntimeAdaptersForTesting)

const providerSettings = { openai: row("openai"), groq: row("groq") }

const providersOf = (mappings: ReturnType<typeof currentTierMappings>, alias = "fast") => [
  ...new Set(
    mappings?.find((mapping) => mapping.alias === alias)?.providers.map((entry) => entry.providerId)
  ),
]

describe("currentTierMappings", () => {
  it("creates the tiers from the providers that can run here", () => {
    readiness({ openai: "ready" })
    const mappings = currentTierMappings({ providerSettings })
    expect(mappings?.map((mapping) => mapping.alias)).toEqual([
      "fast",
      "balanced",
      "powerful",
      "reasoning",
      "coding",
    ])
    for (const { alias } of mappings!) expect(providersOf(mappings, alias)).toEqual(["openai"])
  })

  it("stores nothing while no provider can run", () => {
    readiness({})
    expect(currentTierMappings({ providerSettings })).toBeUndefined()
    const empty: never[] = []
    expect(currentTierMappings({ providerSettings, modelMappings: empty })).toBe(empty)
  })

  it("leads with the default provider among the ready ones", () => {
    readiness({ openai: "ready", groq: "ready" })
    const lead = (defaultProvider: string) =>
      currentTierMappings({ providerSettings, defaultProvider })?.find(
        (mapping) => mapping.alias === "balanced"
      )?.providers[0].providerId
    expect(lead("groq")).toBe("groq")
    expect(lead("openai")).toBe("openai")
  })

  it("follows a provider that was set up later, and an edited tier does not", () => {
    readiness({ openai: "ready" })
    const [fast, balanced, ...rest] = currentTierMappings({ providerSettings })!
    const edited = { ...balanced, updatedAt: balanced.createdAt + 1 }
    const stored = [fast, edited, ...rest]
    expect(currentTierMappings({ providerSettings, modelMappings: stored })).toBe(stored)

    readiness({ openai: "ready", groq: "ready" })
    const after = currentTierMappings({ providerSettings, modelMappings: stored })
    expect(providersOf(after, "fast").sort()).toEqual(["groq", "openai"])
    expect(after?.[1]).toBe(edited)
  })

  it("leaves a paired Host's aliases alone, whatever can run here", () => {
    readiness({ openai: "ready" })
    const stored = currentTierMappings({ providerSettings })!
    jest.mocked(aliasesFollowHost).mockReturnValue(true)
    readiness({ groq: "ready" })
    expect(currentTierMappings({ providerSettings, modelMappings: stored })).toBe(stored)
    expect(currentTierMappings({ providerSettings })).toBeUndefined()
    jest.mocked(aliasesFollowHost).mockReturnValue(false)
  })
})
