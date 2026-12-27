import { buildLeadExecutionConfig } from "./lead-execution"
import type { AppSettings } from "@cognia/agent-config-types"
import type { AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"

function makeLead(config: AgentTeammate["config"] = {}): Pick<AgentTeammate, "config"> {
  return { config }
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-8",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "sk-ant-test", defaultModel: "claude-opus-4-8" },
    },
    ...overrides,
  } as AppSettings
}

describe("buildLeadExecutionConfig", () => {
  it("threads the app's provider snapshot through so the lead can resolve at all", () => {
    const cfg = buildLeadExecutionConfig({ lead: makeLead(), settings: makeSettings() })

    expect(cfg.providerSettings).toEqual({
      anthropic: { enabled: true, apiKey: "sk-ant-test", defaultModel: "claude-opus-4-8" },
    })
    expect(cfg.defaultProvider).toBe("anthropic")
  })

  it("hands the app default pair over instead of naming it itself", () => {
    const cfg = buildLeadExecutionConfig({ lead: makeLead(), settings: makeSettings() })

    // Naming it would pin the run to it, and Auto as the default would never apply.
    expect(cfg.provider).toBeUndefined()
    expect(cfg.model).toBeUndefined()
    expect(cfg).toMatchObject({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-8" })
  })

  it("does not inherit an app default that belongs to an external agent", () => {
    // The composer writes an agent's own model into the app default when a
    // model is picked on a chat with no row yet. It names no provider model, so
    // inheriting it here put the team lead on an id nothing can dispatch.
    const cfg = buildLeadExecutionConfig({
      lead: makeLead(),
      settings: makeSettings({
        defaultModel: "commandcode/meta/muse-spark-1.3-contributor",
        defaultProvider: externalAgentProviderId("pi-rpc"),
      }),
    })

    expect(cfg.defaultModel).toBeUndefined()
    expect(cfg.defaultProvider).toBeUndefined()
  })

  it("prefers an explicit lead provider and model over the application defaults", () => {
    const cfg = buildLeadExecutionConfig({
      lead: makeLead({ provider: "openai", model: "gpt-5.6-sol" }),
      settings: makeSettings(),
    })

    expect(cfg.provider).toBe("openai")
    expect(cfg.model).toBe("gpt-5.6-sol")
  })

  it("names no model for a lead that pins only a provider", () => {
    const cfg = buildLeadExecutionConfig({
      lead: makeLead({ provider: "openai" }),
      settings: makeSettings({ defaultModel: "claude-opus-4-8" }),
    })

    expect(cfg.provider).toBe("openai")
    expect(cfg.model).toBeUndefined()
  })

  it("infers the serving provider for a model-only lead override from the catalog", () => {
    const cfg = buildLeadExecutionConfig({
      lead: makeLead({ model: "gpt-5.6" }),
      settings: makeSettings({
        providerSettings: {
          anthropic: {
            providerId: "anthropic",
            enabled: true,
            apiKey: "sk-ant-test",
            defaultModel: "claude-opus-4-8",
          },
          openai: {
            providerId: "openai",
            enabled: true,
            apiKey: "sk-openai-test",
            enabledModels: ["gpt-5.6"],
          },
        } as unknown as AppSettings["providerSettings"],
      }),
    })

    expect(cfg.provider).toBe("openai")
    expect(cfg.model).toBe("gpt-5.6")
  })

  it("inherits provider and model from the lead's backing agent when the lead sets neither", () => {
    const cfg = buildLeadExecutionConfig({
      lead: makeLead(),
      baseAgent: { providerId: "openai", model: "gpt-5.6" },
      settings: makeSettings({
        providerSettings: {
          anthropic: {
            providerId: "anthropic",
            enabled: true,
            apiKey: "sk-ant-test",
            defaultModel: "claude-opus-4-8",
          },
          openai: {
            providerId: "openai",
            enabled: true,
            apiKey: "sk-openai-test",
            enabledModels: ["gpt-5.6"],
          },
        } as unknown as AppSettings["providerSettings"],
      }),
    })

    expect(cfg.provider).toBe("openai")
    expect(cfg.model).toBe("gpt-5.6")
  })

  it("leaves provider open for a routing alias so the router picks the provider", () => {
    const cfg = buildLeadExecutionConfig({
      lead: makeLead({ model: "fast" }),
      settings: makeSettings({
        modelMappings: [
          {
            alias: "fast",
            enabled: true,
            providers: [{ providerId: "openai", modelId: "gpt-5.6-mini" }],
          },
        ] as AppSettings["modelMappings"],
      }),
    })

    expect(cfg.provider).toBeUndefined()
    expect(cfg.model).toBe("fast")
  })

  it("carries the lead's own effort and temperature, an explicit 0 included", () => {
    const cfg = buildLeadExecutionConfig({
      lead: makeLead({ effort: "high", temperature: 0, permissionMode: "plan" }),
      settings: makeSettings(),
    })

    expect(cfg.effort).toBe("high")
    expect(cfg.temperature).toBe(0)
    // Planning and review run no tools: a permission cap has nothing to narrow.
    expect(cfg).not.toHaveProperty("permissionMode")
  })

  it("sends no effort or temperature the lead did not set", () => {
    const cfg = buildLeadExecutionConfig({ lead: makeLead(), settings: makeSettings() })

    expect(cfg).not.toHaveProperty("effort")
    expect(cfg).not.toHaveProperty("temperature")
  })

  it("passes custom providers through so a custom-provider lead resolves", () => {
    const customProviders = [
      {
        id: "my-gateway",
        name: "My Gateway",
        isCustom: true as const,
        enabled: true,
        apiProtocol: "openai",
        baseURL: "https://gateway.example/v1",
        apiKey: "sk-gw",
        defaultModel: "gpt-5.6-sol",
      },
    ]
    const cfg = buildLeadExecutionConfig({
      lead: makeLead({ provider: "my-gateway" as never }),
      settings: makeSettings({
        customProviders: customProviders as unknown as AppSettings["customProviders"],
      }),
    })

    expect(cfg.provider).toBe("my-gateway")
    expect(cfg.customProviders).toHaveLength(1)
    expect(cfg.customProviders?.[0]?.id).toBe("my-gateway")
  })

  it("sends no defaultProvider when the app has not chosen one", () => {
    const cfg = buildLeadExecutionConfig({
      lead: makeLead(),
      settings: makeSettings({ defaultProvider: undefined, defaultModel: undefined }),
    })
    expect(cfg).not.toHaveProperty("defaultProvider")
    expect(cfg).not.toHaveProperty("model")
  })

  it("leaves out settings that have not loaded", () => {
    // What a run with nothing to run on is told is the executor's to say.
    expect(buildLeadExecutionConfig({ lead: makeLead(), settings: null })).toEqual({})
  })
})
