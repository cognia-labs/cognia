import type { AppSettings } from "@cognia/agent-config-types"
import type { ProviderSignIns } from "@/lib/ai/model-options"
import { useCircuitBreakerStore } from "@/stores/settings/circuit-breaker-store"
jest.mock("@/lib/subscription/core/provider-registry", () => ({
  ...jest.requireActual("@/lib/subscription/core/provider-registry"),
  // Plans come from provider plugins.
  getSubscriptionProvider: (id: string) =>
    id.startsWith("plan-")
      ? { id, billingMode: "subscription" }
      : id === "codex"
        ? { id, authMode: "codex-oauth" }
        : undefined,
}))
let mockSignIns: ProviderSignIns = { accounts: {}, anthropicHost: null }
jest.mock("@/lib/ai/provider-availability", () => ({
  ...jest.requireActual("@/lib/ai/provider-availability"),
  getProviderSignIns: () => mockSignIns,
}))
import {
  routingAttemptPolicy,
  staysOnBilling,
  withinBilling,
  type AttemptPolicySettings,
} from "./attempt-policy"

const settingsOf = (patch: Partial<AppSettings>) => patch as AttemptPolicySettings
const pair = (providerId: string, modelId = "m") => ({ providerId, modelId })

const plan = {
  specialFallbacks: {
    contextWindowExceeded: [pair("big")],
    contentPolicy: [pair("other")],
  },
  retryPolicy: { timeout: { maxRetries: 0 } },
}

beforeEach(() => {
  mockSignIns = { accounts: {}, complete: true, anthropicHost: false }
  useCircuitBreakerStore.getState().resetAll()
  useCircuitBreakerStore.getState().setEnabled(false)
})

describe("routingAttemptPolicy", () => {
  it("carries the user's switch, limit and the mapping's own rules", () => {
    expect(
      routingAttemptPolicy({
        settings: settingsOf({
          routingFallbackEnabled: false,
          routingConfig: { maxFallbackAttempts: 7 } as AppSettings["routingConfig"],
        }),
        plan,
      })
    ).toMatchObject({ fallbackEnabled: false, maxFallbackAttempts: 7, ...plan })
    expect(routingAttemptPolicy({ settings: null }).fallbackEnabled).toBe(true)
  })

  it("bounds a ledgered turn and never takes its refused answer to another model", () => {
    const policy = routingAttemptPolicy({
      settings: settingsOf({
        routingConfig: { maxFallbackAttempts: 7 } as AppSettings["routingConfig"],
      }),
      plan,
      ledgeredReroutes: 2,
    })
    expect(policy.maxFallbackAttempts).toBe(2)
    expect(policy.specialFallbacks).toEqual({ contextWindowExceeded: [pair("big")] })
  })

  it("keeps to the data policy", () => {
    const { allows } = routingAttemptPolicy({
      settings: settingsOf({
        autoRouting: {
          dataPolicy: { locality: "any", excludedProviderIds: ["groq"] },
        } as AppSettings["autoRouting"],
      }),
    })
    expect(allows!(pair("groq"), pair("openai"))).toBe(false)
    expect(allows!(pair("mistral"), pair("openai"))).toBe(true)
  })

  it("keeps a Claude Code thread on providers Claude Code serves", () => {
    const policy = (engine?: "claude-agent-sdk") => routingAttemptPolicy({ settings: null, engine })
    expect(policy("claude-agent-sdk").allows!(pair("openai"), pair("anthropic"))).toBe(false)
    expect(policy().allows!(pair("openai"), pair("anthropic"))).toBe(true)
  })

  it("passes over a deployment whose breaker is open, and only that one", () => {
    useCircuitBreakerStore.getState().setEnabled(true)
    for (let i = 0; i < 20; i++) {
      useCircuitBreakerStore.getState().recordFailure("openai", { modelId: "m" })
    }
    const { allows } = routingAttemptPolicy({ settings: null })
    expect(allows!(pair("openai"), pair("anthropic"))).toBe(false)
    expect(allows!(pair("openai", "other"), pair("anthropic"))).toBe(true)
  })
})

describe("who pays for the next attempt", () => {
  const settings = settingsOf({})
  const plan = pair("plan-a")
  const key = pair("openai")

  it("tells when Auto stayed on a plan it could have left", () => {
    const policy = routingAttemptPolicy({ settings })
    expect(policy.keptOnPlan!()).toBe(false)
    expect(policy.allows!(key, plan)).toBe(false)
    expect(policy.keptOnPlan!()).toBe(true)
  })

  it("does not blame the plan for a candidate that is out for another reason", () => {
    const policy = routingAttemptPolicy({
      settings: settingsOf({
        autoRouting: {
          dataPolicy: { locality: "any", excludedProviderIds: ["openai"] },
        } as AppSettings["autoRouting"],
      }),
    })
    expect(policy.allows!(key, plan)).toBe(false)
    expect(policy.keptOnPlan!()).toBe(false)
  })

  it("lets the user's own alias go on, and says that a key pays from there", () => {
    const policy = routingAttemptPolicy({ settings, plan: { mayChangePayer: true } })
    expect(policy.allows!(key, plan)).toBe(true)
    expect(policy.startsBilling!(key, plan)).toBe(true)
    expect(policy.startsBilling!(plan, key)).toBe(false)
    expect(policy.startsBilling!(pair("groq"), key)).toBe(false)
  })

  it("passes over a provider that refused its key", () => {
    const { allows } = routingAttemptPolicy({
      settings: settingsOf({
        providerSettings: {
          openai: {
            providerId: "openai",
            apiKey: "sk",
            enabled: true,
            defaultModel: "m",
            apiKeyUsageStats: { sk: { usageCount: 1, lastUsed: 1, errorCount: 0, refusedAt: 2 } },
          },
        },
      }),
    })
    expect(allows!(pair("openai"), pair("groq"))).toBe(false)
    expect(allows!(pair("groq"), pair("openai"))).toBe(true)
  })
})

describe("staysOnBilling", () => {
  const settings = settingsOf({
    customProviders: [
      { id: "siwc", apiProtocol: "chatgpt-siwc" },
    ] as unknown as AppSettings["customProviders"],
  })

  it.each([
    ["a plan to a metered key", "plan-a", "openai", false],
    ["a plan to another plan", "plan-a", "plan-b", true],
    ["a metered key to a plan", "openai", "plan-a", true],
    ["one metered key to another", "openai", "groq", true],
    ["anything to a ChatGPT sign-in", "openai", "siwc", false],
    ["a ChatGPT sign-in to anything", "siwc", "openai", false],
    ["another model of the same provider", "plan-a", "plan-a", true],
    ["a provider whose plugin is gone to anything", "unloaded:plan", "openai", false],
  ])("%s", (_name, from, to, allowed) => {
    expect(staysOnBilling(settings, from, to)).toBe(allowed)
  })

  it("lets a plan turn into a key on the user's own alias, and still nothing else", () => {
    const own = { mayChangePayer: true as const }
    expect(staysOnBilling(settings, "plan-a", "openai", own)).toBe(true)
    expect(staysOnBilling(settings, "openai", "siwc", own)).toBe(false)
    expect(staysOnBilling(settings, "siwc", "openai", own)).toBe(false)
  })

  it("counts a sign-in that the turn would use as a plan", () => {
    mockSignIns = { accounts: { anthropic: true, codex: true }, anthropicHost: true }
    expect(staysOnBilling(settings, "codex", "openai")).toBe(false)
    // Claude Code signs in to Anthropic, and Cognia's own loop cannot.
    expect(staysOnBilling(settings, "anthropic", "openai")).toBe(false)
    expect(staysOnBilling(settings, "anthropic", "openai", { engine: "ai-sdk" })).toBe(true)
    expect(staysOnBilling(settings, "codex", "anthropic")).toBe(true)
  })

  it("leaves out every candidate that would change who pays", () => {
    const kept = (...ids: string[]) =>
      withinBilling(
        settings,
        ids.map((id) => pair(id))
      ).map(({ providerId }) => providerId)
    expect(kept("plan-a", "openai", "plan-b", "groq")).toEqual(["plan-a", "plan-b"])
    // Compared with the last one that may run, not with the one left out.
    expect(kept("openai", "plan-a", "groq")).toEqual(["openai", "plan-a"])
    expect(kept("openai", "siwc", "groq")).toEqual(["openai", "groq"])
    expect(kept()).toEqual([])
  })
})
