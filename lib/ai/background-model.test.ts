import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"

let mockHostKeyed: ReadonlySet<string> = new Set()
jest.mock("@/lib/host-secrets/remote-host-keys", () => {
  const actual = jest.requireActual<typeof import("@/lib/host-secrets/remote-host-keys")>(
    "@/lib/host-secrets/remote-host-keys"
  )
  return {
    ...actual,
    withRemoteHostKeyedProviders: (
      settings: Parameters<typeof actual.withRemoteHostKeyedProviders>[0],
      keyed?: Parameters<typeof actual.withRemoteHostKeyedProviders>[1]
    ) => actual.withRemoteHostKeyedProviders(settings, keyed ?? mockHostKeyed),
  }
})

const mockBilling = jest.fn()
jest.mock("@/lib/ai/routing/route-notices", () => ({
  announceBillingStart: (...args: unknown[]) => mockBilling(...args),
}))

import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "@cognia/provider-routing/runtime-adapters"
import {
  cheapestModelOf,
  openBackgroundLanguageModel,
  pickBackgroundModel,
  resolveBackgroundConnection,
} from "./background-model"

function settingsOf(over: Record<string, unknown> = {}): AppSettings {
  return {
    defaultProvider: "openai",
    defaultModel: "gpt-4o",
    providerSettings: {
      anthropic: { enabled: false },
      openai: { enabled: true, apiKey: "sk-openai" },
    },
    ...over,
  } as unknown as AppSettings
}

function sessionOf(over: Record<string, unknown> = {}): ChatSession {
  return { id: "s1", ...over } as unknown as ChatSession
}

const LOCAL_ONLY = { autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } } }
const OLLAMA = { ollama: { enabled: true, defaultModel: "llama3.2" } }

function mapping(alias: string, ...providers: { providerId: string; modelId: string }[]) {
  return {
    id: `m-${alias}`,
    alias,
    providers,
    distribution: "priority",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  }
}

beforeEach(() => {
  mockHostKeyed = new Set()
})

describe("the data policy", () => {
  it("binds the app default and the conversation's model, with Auto off", () => {
    const settings = settingsOf(LOCAL_ONLY)
    for (const session of [null, sessionOf({ providerOverride: "openai", model: "gpt-4o" })]) {
      expect(pickBackgroundModel({ settings, session })).toEqual({
        kind: "refused",
        reason: "data-policy",
        providerId: "openai",
      })
    }
  })

  it("binds an excluded provider and one outside the allow list", () => {
    for (const autoRouting of [
      { excludedProviders: ["openai"] },
      { dataPolicy: { locality: "any", excludedProviderIds: ["openai"] } },
      { dataPolicy: { locality: "any", allowedProviderIds: ["anthropic"] } },
    ]) {
      expect(pickBackgroundModel({ settings: settingsOf({ autoRouting }) })).toMatchObject({
        kind: "refused",
        reason: "data-policy",
      })
    }
  })

  it("uses an allowed tier model instead when there is one", () => {
    const settings = settingsOf({
      ...LOCAL_ONLY,
      providerSettings: { ...settingsOf().providerSettings, ...OLLAMA },
      modelMappings: [
        mapping(
          "fast",
          { providerId: "openai", modelId: "gpt-4o-mini" },
          { providerId: "ollama", modelId: "llama3.2" }
        ),
      ],
    })
    expect(pickBackgroundModel({ settings, role: "utility" })).toEqual({
      kind: "picked",
      providerId: "ollama",
      modelId: "llama3.2",
    })
  })

  it("does not bind a provider named for the feature, or the conversation's own turn", () => {
    const settings = settingsOf(LOCAL_ONLY)
    expect(
      pickBackgroundModel({ settings, override: { provider: "openai", model: "gpt-4o-mini" } })
    ).toEqual({ kind: "picked", providerId: "openai", modelId: "gpt-4o-mini" })
    expect(
      pickBackgroundModel({
        settings,
        session: sessionOf({ providerOverride: "openai", model: "gpt-4o" }),
        ownTurn: true,
      })
    ).toEqual({ kind: "picked", providerId: "openai", modelId: "gpt-4o" })
  })

  it("binds what an alias or Auto picks even in the conversation's own turn", () => {
    const openAiOnly = [mapping("fast", { providerId: "openai", modelId: "gpt-4o-mini" })]
    for (const enabled of [false, true]) {
      expect(
        pickBackgroundModel({
          settings: settingsOf({
            autoRouting: { enabled, dataPolicy: { locality: "local-only" } },
            modelMappings: openAiOnly,
          }),
          session: sessionOf({ model: enabled ? "auto" : "fast" }),
          ownTurn: true,
        })
      ).toEqual({ kind: "refused", reason: "data-policy", providerId: "openai" })
    }
  })

  it("judges a provider by its address, not its name", () => {
    const settings = settingsOf({
      ...LOCAL_ONLY,
      defaultProvider: "ollama",
      defaultModel: "llama3.2",
      providerSettings: {
        ollama: { enabled: true, baseURL: "https://ollama.example.com/v1" },
      },
    })
    expect(pickBackgroundModel({ settings })).toMatchObject({ reason: "data-policy" })
  })
})

describe("Auto with nothing left to route to", () => {
  const auto = (row: Record<string, unknown>, routing: Record<string, unknown> = {}) =>
    pickBackgroundModel({
      settings: settingsOf({
        defaultModel: "gpt-4o",
        autoRouting: { enabled: true, ...routing },
        providerSettings: {
          anthropic: { enabled: false },
          openai: { enabled: true, apiKey: "sk-openai", ...row },
        },
      }),
      session: sessionOf({ model: "auto" }),
    })

  it("falls back to the app default only while that model may run", () => {
    const outOfAuto = { enabledModels: ["gpt-4o"], autoExcludedModels: ["gpt-4o"] }
    expect(auto(outOfAuto)).toEqual({ kind: "picked", providerId: "openai", modelId: "gpt-4o" })
    const defaultOff = { enabledModels: ["gpt-4o-mini"], autoExcludedModels: ["gpt-4o-mini"] }
    expect(auto(defaultOff)).toMatchObject({
      kind: "refused",
      reason: "not-configured",
    })
    expect(auto(outOfAuto, { excludedProviders: ["openai"] })).toMatchObject({
      kind: "refused",
      reason: "data-policy",
      providerId: "openai",
    })
  })
})

describe("provider and model are one pair", () => {
  const settings = settingsOf({
    providerSettings: {
      anthropic: { enabled: false },
      openai: { enabled: true, apiKey: "sk-openai" },
      deepseek: { enabled: true, apiKey: "sk-deepseek", defaultModel: "deepseek-v4-pro" },
    },
  })

  it("runs an override without a model on that provider's default, never the session's model", () => {
    const session = sessionOf({ providerOverride: "openai", model: "gpt-4o" })
    expect(
      pickBackgroundModel({
        settings,
        session,
        override: { provider: "deepseek" },
        role: "utility",
      })
    ).toEqual({ kind: "picked", providerId: "deepseek", modelId: "deepseek-v4-pro" })
  })

  it("runs an override without a provider on one that offers the model", () => {
    expect(pickBackgroundModel({ settings, override: { model: "deepseek-v4-pro" } })).toEqual({
      kind: "picked",
      providerId: "deepseek",
      modelId: "deepseek-v4-pro",
    })
  })

  it("passes over a provider that has no key when another one offers the model", () => {
    const relay = {
      id: "relay",
      name: "Relay",
      enabled: true,
      baseURL: "https://relay.example/v1",
      apiKey: "sk-relay",
      models: ["gpt-4o"],
    }
    const keyless = settingsOf({
      defaultProvider: "deepseek",
      defaultModel: "deepseek-v4-pro",
      providerSettings: {
        anthropic: { enabled: false },
        openai: { enabled: true },
        deepseek: { enabled: true, apiKey: "sk-deepseek" },
      },
      customProviders: [relay],
    })
    expect(pickBackgroundModel({ settings: keyless, override: { model: "gpt-4o" } })).toEqual({
      kind: "picked",
      providerId: "relay",
      modelId: "gpt-4o",
    })
  })

  it("takes an agent's model only for the role it names, below the conversation's", () => {
    const agent = {
      providerId: "deepseek",
      model: "deepseek-v4-pro",
      modelRouting: { plan: "deepseek-v4-flash" },
    }
    expect(pickBackgroundModel({ settings, agent, role: "plan" })).toEqual({
      kind: "picked",
      providerId: "deepseek",
      modelId: "deepseek-v4-flash",
    })
    expect(
      pickBackgroundModel({
        settings,
        agent,
        role: "plan",
        session: sessionOf({ providerOverride: "openai", model: "gpt-4o" }),
      })
    ).toEqual({ kind: "picked", providerId: "openai", modelId: "gpt-4o" })
  })

  it("ignores a default that belongs to an external agent", () => {
    const marker = externalAgentProviderId("pi-rpc")
    const pick = pickBackgroundModel({
      settings: settingsOf({
        defaultProvider: marker,
        defaultModel: "commandcode/meta/muse-spark-1.3",
        providerSettings: {
          anthropic: { enabled: true, apiKey: "sk-ant", defaultModel: "claude-sonnet-4-6" },
        },
      }),
      session: sessionOf({ providerOverride: marker, model: "commandcode/x" }),
    })
    expect(pick).toEqual({
      kind: "picked",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
    })
  })

  it("does not run a planning model without a provider on the main model's", () => {
    const row = (id: string) => ({
      id,
      name: id,
      protocol: "openai",
      baseURL: `https://${id}.example.com/v1`,
      apiKey: "sk",
      enabled: true,
      customModels: [`${id}-main`, "shared"],
      defaultModel: `${id}-main`,
    })
    const settings = settingsOf({
      defaultProvider: "b",
      defaultModel: "b-main",
      customProviders: [row("b"), row("d")],
    })
    // `null`: the planning model was saved without a provider. It ran on `b`,
    // and still does after the main model moved to `d`.
    const agent = {
      model: "d-main",
      providerId: "d",
      modelRouting: { plan: "shared", planProviderId: null },
    }
    expect(pickBackgroundModel({ settings, agent, role: "plan" })).toEqual({
      kind: "picked",
      providerId: "b",
      modelId: "shared",
    })
    // What the conversation names itself still comes from where its turns run.
    const pick = (session: Parameters<typeof sessionOf>[0]) =>
      pickBackgroundModel({ settings, agent, role: "plan", session: sessionOf(session) })
    expect(pick({ model: "shared" })).toMatchObject({ providerId: "d", modelId: "shared" })
    expect(pick({ providerOverride: "d" })).toMatchObject({ providerId: "d", modelId: "d-main" })
    // The same when the planning model names a provider of its own.
    const elsewhere = { ...agent, modelRouting: { plan: "b-main", planProviderId: "b" } }
    expect(
      pickBackgroundModel({
        settings,
        agent: elsewhere,
        role: "plan",
        session: sessionOf({ model: "shared" }),
      })
    ).toMatchObject({ providerId: "d", modelId: "shared" })
  })
})

describe("routing words never reach a vendor", () => {
  const base = {
    providerSettings: {
      anthropic: { enabled: false },
      openai: { enabled: true, apiKey: "sk-openai", defaultModel: "gpt-4o" },
      deepseek: { enabled: true, apiKey: "sk-deepseek" },
    },
    modelMappings: [
      mapping("fast", { providerId: "deepseek", modelId: "deepseek-v4-pro" }),
      mapping("balanced", { providerId: "openai", modelId: "gpt-4.1" }),
    ],
  }

  it.each([
    ["the feature's setting", { override: { model: "auto" } }],
    ["the session", { session: sessionOf({ model: "auto" }) }],
    ["the agent", { agent: { model: "auto" } }],
  ])('treats "auto" from %s as no model while Auto is off', (_source, request) => {
    expect(pickBackgroundModel({ settings: settingsOf(base), ...request })).toEqual({
      kind: "picked",
      providerId: "openai",
      modelId: "gpt-4o",
    })
  })

  it('treats a default model of "auto" as no model while Auto is off', () => {
    expect(
      pickBackgroundModel({ settings: settingsOf({ ...base, defaultModel: "auto" }) })
    ).toEqual({ kind: "picked", providerId: "openai", modelId: "gpt-4o" })
  })

  it("uses the role's tier while Auto is on", () => {
    const settings = settingsOf({
      ...base,
      autoRouting: { enabled: true, candidateAliases: ["fast", "balanced"] },
    })
    const session = sessionOf({ model: "auto" })
    expect(pickBackgroundModel({ settings, session, role: "utility" })).toMatchObject({
      modelId: "deepseek-v4-pro",
    })
    expect(pickBackgroundModel({ settings, session, role: "plan" })).toMatchObject({
      modelId: "gpt-4.1",
    })
  })

  it("keeps a model picked under its provider although an alias has its name", () => {
    const settings = settingsOf({
      ...base,
      modelMappings: [mapping("gpt-4.1", { providerId: "deepseek", modelId: "deepseek-v4-pro" })],
    })
    const picked = { kind: "picked", providerId: "openai", modelId: "gpt-4.1" }
    expect(
      pickBackgroundModel({ settings, override: { provider: "openai", model: "gpt-4.1" } })
    ).toEqual(picked)
    expect(
      pickBackgroundModel({
        settings,
        session: sessionOf({ providerOverride: "openai", model: "gpt-4.1" }),
      })
    ).toEqual(picked)
  })

  it("lets Auto choose for the one role an agent leaves to it", () => {
    const agentOf = (modelRouting: object) => ({
      providerId: "openai",
      model: "gpt-4o",
      modelRouting,
    })
    const request = { agent: agentOf({ utility: "auto" }), role: "utility" as const }
    const autoRouting = { enabled: true, candidateAliases: ["fast", "balanced"] }
    const settings = settingsOf({ ...base, autoRouting })
    expect(pickBackgroundModel({ settings, ...request })).toMatchObject({
      providerId: "deepseek",
      modelId: "deepseek-v4-pro",
    })
    expect(
      pickBackgroundModel({ settings, agent: agentOf({ plan: "auto" }), role: "plan" })
    ).toMatchObject({ providerId: "openai", modelId: "gpt-4.1" })
    // Off, it names nothing, and the conversation's provider does the work.
    expect(pickBackgroundModel({ settings: settingsOf(base), ...request })).toMatchObject({
      providerId: "openai",
    })
  })

  it.each([
    ["the feature's setting", { override: { model: "fast" } }],
    [
      "the feature's setting beside a provider",
      { override: { provider: "openai", model: "fast" } },
    ],
    ["the session", { session: sessionOf({ model: "fast" }) }],
    ["the agent", { agent: { model: "fast" } }],
  ])("runs the alias's own model when %s names one", (_source, request) => {
    expect(pickBackgroundModel({ settings: settingsOf(base), ...request })).toEqual({
      kind: "picked",
      providerId: "deepseek",
      modelId: "deepseek-v4-pro",
    })
  })

  it("runs a default alias's own model", () => {
    const settings = settingsOf({ ...base, defaultProvider: undefined, defaultModel: "balanced" })
    expect(pickBackgroundModel({ settings })).toEqual({
      kind: "picked",
      providerId: "openai",
      modelId: "gpt-4.1",
    })
  })
})

describe("cheapestModelOf", () => {
  it("prefers the model the cheapest tier names for the provider", () => {
    const settings = settingsOf({
      modelMappings: [mapping("fast", { providerId: "openai", modelId: "gpt-4.1-nano" })],
    })
    expect(cheapestModelOf("openai", settings)).toBe("gpt-4.1-nano")
  })

  it("names a current model cheaper than the session's when no tier does", () => {
    const cheap = cheapestModelOf("openai", settingsOf())
    expect(cheap).toBeTruthy()
    expect(cheap).not.toBe("gpt-4o")
  })

  it("names none for a relay whose list is unknown, a local engine or a custom provider", () => {
    const settings = settingsOf({
      providerSettings: {
        openai: { enabled: true, apiKey: "k", baseURL: "https://relay.example.com/v1" },
        ...OLLAMA,
      },
      customProviders: [
        { id: "mine", name: "Mine", baseURL: "https://llm.example.com/v1", models: ["m1"] },
      ],
    })
    expect(cheapestModelOf("openai", settings)).toBeUndefined()
    expect(cheapestModelOf("ollama", settings)).toBeUndefined()
    expect(cheapestModelOf("mine", settings)).toBeUndefined()
  })

  it("is what the utility role runs on, and only that role", () => {
    const settings = settingsOf()
    const cheap = cheapestModelOf("openai", settings)
    expect(pickBackgroundModel({ settings, role: "utility" })).toMatchObject({ modelId: cheap })
    expect(pickBackgroundModel({ settings, role: "execute" })).toMatchObject({ modelId: "gpt-4o" })
  })
})

describe("resolveBackgroundConnection", () => {
  const connect = (settings: AppSettings, over: Record<string, unknown> = {}) =>
    resolveBackgroundConnection({ settings, featureId: "test", ...over })

  it("returns the key, address, headers and protocol of one row", () => {
    const settings = settingsOf({
      providerSettings: {
        openai: {
          enabled: true,
          apiKey: "sk-relay",
          baseURL: "https://relay.example.com/v1",
          customHeaders: { "x-tenant": "acme" },
        },
      },
    })
    expect(connect(settings)).toMatchObject({
      kind: "resolved",
      providerId: "openai",
      model: "gpt-4o",
      protocol: "openai",
      apiKey: "sk-relay",
      baseURL: "https://relay.example.com/v1",
      headers: { "x-tenant": "acme" },
    })
  })

  it("refuses a custom provider without an address instead of sending its key to OpenAI", () => {
    const settings = settingsOf({
      defaultProvider: "mine",
      defaultModel: "m1",
      customProviders: [
        { id: "mine", name: "Mine", baseURL: "", apiKey: "sk-mine", models: ["m1"], enabled: true },
      ],
    })
    expect(connect(settings)).toMatchObject({
      kind: "refused",
      reason: "not-configured",
      nextAction: "configure_base_url",
    })
  })

  it("never uses a relay's key for another provider", () => {
    const settings = settingsOf({
      activeProviderId: "ccswitch:claude:relay",
      apiKey: "FAKE-RELAY",
      providerSettings: { openai: { enabled: true } },
    })
    expect(connect(settings)).toMatchObject({ kind: "refused", nextAction: "add_api_key" })
  })

  describe("the top-level key", () => {
    const corp = {
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      providerSettings: {
        anthropic: {
          enabled: true,
          apiKey: "FAKE-CORP",
          baseURL: "https://corp.example.com",
          customHeaders: { "X-Corp": "FAKE-TOKEN" },
        },
      },
    }

    it("stands in for the row, address and headers included, while its relay is active", () => {
      const connection = connect(
        settingsOf({
          ...corp,
          activeProviderId: "ccswitch:claude:relay",
          apiKey: "FAKE-RELAY",
          apiBaseUrl: "https://relay.example.com",
        })
      )
      expect(connection).toMatchObject({
        apiKey: "FAKE-RELAY",
        baseURL: "https://relay.example.com",
      })
      expect(JSON.stringify(connection)).not.toContain("FAKE-TOKEN")
    })

    it("is not read when no relay stored it", () => {
      const leftover = { apiKey: "FAKE-OLD", apiBaseUrl: "https://old.example.com" }
      expect(connect(settingsOf({ ...corp, ...leftover }))).toMatchObject({
        apiKey: "FAKE-CORP",
        baseURL: "https://corp.example.com",
      })
      expect(
        connect(
          settingsOf({
            ...corp,
            ...leftover,
            providerSettings: {
              anthropic: { enabled: true, baseURL: "https://corp.example.com" },
            },
          })
        )
      ).not.toMatchObject({ apiKey: "FAKE-OLD" })
    })
  })

  it("counts a key the paired Host holds, only when the Host sends the call", () => {
    mockHostKeyed = new Set(["openai"])
    const settings = settingsOf({ providerSettings: { anthropic: { enabled: false } } })
    expect(connect(settings, { viaPairedHost: true })).toMatchObject({
      kind: "resolved",
      providerId: "openai",
    })
    expect(connect(settings)).toMatchObject({ kind: "refused" })
  })

  describe("on a plan that cannot answer", () => {
    // `groq` stands for the plan and its breaker is open.
    beforeEach(() => {
      mockBilling.mockClear()
      setProviderRoutingRuntimeAdapters({
        getCredential: (id) => ({ plan: id === "groq", refused: false }),
        getDeploymentCircuitBreakerState: (key) => (key.startsWith("groq") ? "open" : "closed"),
      })
    })
    afterEach(() => resetProviderRoutingRuntimeAdaptersForTesting())

    const onAlias = (isDefault = false) => ({
      settings: settingsOf({
        providerSettings: {
          anthropic: { enabled: false },
          groq: { enabled: true, apiKey: "FAKE-PLAN" },
          openai: { enabled: true, apiKey: "sk-openai" },
        },
        modelMappings: [
          {
            ...mapping(
              "mine",
              { providerId: "groq", modelId: "llama" },
              { providerId: "openai", modelId: "gpt-4o" }
            ),
            isDefault,
          },
        ],
      }),
      featureId: "t",
      session: sessionOf({ model: "mine" }),
    })

    it("tells the user when the call goes to the key of their alias, not before", async () => {
      expect(resolveBackgroundConnection(onAlias())).toMatchObject({
        providerId: "openai",
        leftPlan: "groq",
      })
      expect(mockBilling).not.toHaveBeenCalled()
      await expect(openBackgroundLanguageModel(onAlias())).resolves.toMatchObject({
        providerId: "openai",
      })
      expect(mockBilling.mock.calls).toEqual([["groq", "openai"]])
    })

    it("does not run on Cognia's own tier, and says nothing of a bill", async () => {
      await expect(openBackgroundLanguageModel(onAlias(true))).rejects.toThrow(
        "None of the configured models"
      )
      expect(mockBilling).not.toHaveBeenCalled()
    })
  })

  it("says which reason stopped the call", () => {
    expect(connect(settingsOf(LOCAL_ONLY))).toMatchObject({
      kind: "refused",
      reason: "data-policy",
      message: expect.stringContaining("openai"),
    })
  })
})
