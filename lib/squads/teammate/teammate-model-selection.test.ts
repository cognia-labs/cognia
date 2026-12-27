import {
  resolveTeammateModelSelection,
  resolveTeammateTemperature,
  teammateCeilingPermissionMode,
  teammateModelCatalog,
  teammateParameterSupport,
  type TeammateModelCatalog,
} from "./teammate-model-selection"
import type { AgentTeam, AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"

const member = (config: AgentTeammate["config"], role: AgentTeammate["role"] = "teammate") =>
  ({ role, config }) as Pick<AgentTeammate, "config" | "role">
const team = (config: Partial<AgentTeam["config"]> = {}) =>
  ({ config }) as Pick<AgentTeam, "config">

/** gpt-5.6 is served by openai only; claude-sonnet by anthropic and a relay. */
const catalog: TeammateModelCatalog = {
  providersServing: (model) =>
    model === "gpt-5.6" ? ["openai"] : model === "claude-sonnet" ? ["anthropic", "relay"] : [],
  isAlias: (model) => model === "fast" || model === "auto",
}

describe("resolveTeammateModelSelection", () => {
  it("lets the member's own pair win", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({ provider: "openai", model: "gpt-5.6" }),
        team: team({ defaultProvider: "anthropic", defaultModel: "claude-sonnet" }),
        catalog,
      })
    ).toEqual({ provider: "openai", model: "gpt-5.6", source: "member" })
  })

  it("never pairs a member's provider with another level's model", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({ provider: "openai" }),
        team: team({ defaultProvider: "anthropic", defaultModel: "claude-sonnet" }),
        catalog,
      })
    ).toEqual({ provider: "openai", source: "member" })
  })

  it("gives a model-only member the provider that serves it, not a lower level's other vendor", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({ model: "gpt-5.6" }),
        team: team({ defaultProvider: "anthropic" }),
        catalog,
      })
    ).toEqual({ provider: "openai", model: "gpt-5.6", source: "member" })
  })

  it("keeps a lower level's provider when it serves the member's model", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({ model: "claude-sonnet" }),
        team: team({ defaultProvider: "relay" as AgentTeam["config"]["defaultProvider"] }),
        catalog,
      })
    ).toEqual({ provider: "relay", model: "claude-sonnet", source: "member" })
  })

  it("reports a model whose provider cannot be established", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({ model: "claude-sonnet" }),
        team: team(),
        catalog,
      })
    ).toEqual({ model: "claude-sonnet", source: "member", unresolvedProvider: true })
    expect(
      resolveTeammateModelSelection({
        teammate: member({ model: "my-private-model" }),
        team: team(),
        catalog,
      })
    ).toEqual({ model: "my-private-model", source: "member", unresolvedProvider: true })
  })

  it("borrows the nearest provider when no catalog can say otherwise", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({ model: "claude-haiku" }),
        team: team(),
        baseAgent: { providerId: "anthropic", model: "claude-opus" },
      })
    ).toEqual({ provider: "anthropic", model: "claude-haiku", source: "member" })
  })

  it("falls through to the backing agent, then the team default", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({}),
        team: team({ defaultProvider: "openai", defaultModel: "gpt-5.6" }),
        baseAgent: {
          providerId: "anthropic",
          model: "older",
          modelRouting: { execute: "claude-sonnet" },
        },
        catalog,
      })
    ).toEqual({ provider: "anthropic", model: "claude-sonnet", source: "agent" })
    expect(
      resolveTeammateModelSelection({
        teammate: member({}),
        team: team({ defaultProvider: "openai", defaultModel: "gpt-5.6" }),
        catalog,
      })
    ).toEqual({ provider: "openai", model: "gpt-5.6", source: "team" })
  })

  it("leaves the lead off the team default", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({}, "lead"),
        team: team({ defaultProvider: "openai", defaultModel: "gpt-5.6" }),
        catalog,
      })
    ).toEqual({ source: "app" })
  })

  it("treats a routing alias as the whole pair", () => {
    expect(
      resolveTeammateModelSelection({
        teammate: member({ provider: "openai", model: "gpt-5.6" }),
        team: team(),
        modelHint: "fast",
        catalog,
      })
    ).toEqual({ model: "fast", source: "budget", alias: true })
    expect(
      resolveTeammateModelSelection({
        teammate: member({ model: "auto" }),
        team: team({ defaultProvider: "openai" }),
        catalog,
      })
    ).toEqual({ model: "auto", source: "member", alias: true })
  })

  it("answers the app default when nothing names either half", () => {
    expect(resolveTeammateModelSelection({ teammate: member({}), team: team() })).toEqual({
      source: "app",
    })
  })
})

describe("teammateModelCatalog", () => {
  it("indexes enabled providers' models and enabled aliases", () => {
    const view = teammateModelCatalog({
      providerSettings: {
        anthropic: { enabled: true, enabledModels: ["claude-sonnet-4-6"] },
        openai: { enabled: false, enabledModels: ["gpt-5.6"] },
      } as never,
      customProviders: [
        { id: "relay", name: "Relay", enabled: true, customModels: ["claude-sonnet-4-6"] },
        { id: "off", name: "Off", enabled: false, customModels: ["gpt-5.6"] },
      ] as never,
      modelMappings: [
        { alias: "Fast", enabled: true, providers: [] },
        { alias: "powerful", enabled: false, providers: [] },
      ] as never,
    })
    expect(view.providersServing("claude-sonnet-4-6")).toEqual(
      expect.arrayContaining(["anthropic", "relay"])
    )
    // Disabled built-in and custom providers serve nothing.
    expect(view.providersServing("gpt-5.6")).toEqual([])
    expect(view.isAlias?.("fast")).toBe(true)
    expect(view.isAlias?.("auto")).toBe(true)
    expect(view.isAlias?.("powerful")).toBe(false)
  })

  it("finds the model an enabled alias routes to on one provider", () => {
    const view = teammateModelCatalog({
      providerSettings: {},
      modelMappings: [
        {
          alias: "Fast",
          enabled: true,
          providers: [
            { providerId: "openai", modelId: "gpt-5.6-mini" },
            { providerId: "anthropic", modelId: "claude-haiku-4-5" },
          ],
        },
        {
          alias: "powerful",
          enabled: false,
          providers: [{ providerId: "openai", modelId: "gpt-5.6" }],
        },
      ] as never,
    })
    expect(view.aliasModelFor?.("fast", "anthropic")).toBe("claude-haiku-4-5")
    expect(view.aliasModelFor?.("FAST", "openai")).toBe("gpt-5.6-mini")
    expect(view.aliasModelFor?.("fast", "relay")).toBeUndefined()
    // A disabled alias routes nowhere.
    expect(view.aliasModelFor?.("powerful", "openai")).toBeUndefined()
  })

  it("routes a role to no model the user turned off", () => {
    const view = teammateModelCatalog({
      customProviders: [
        { id: "relay", enabled: true, customModels: ["a", "b"], enabledModels: ["b"] },
      ] as never,
      modelMappings: [
        {
          alias: "fast",
          enabled: true,
          providers: ["a", "b"].map((modelId) => ({ providerId: "relay", modelId })),
        },
      ] as never,
    })
    expect(view.aliasModelFor?.("fast", "relay")).toBe("b")
  })

  it("exposes a provider's configured default model for provider-only selections", () => {
    const view = teammateModelCatalog({
      providerSettings: {
        openai: { enabled: true, defaultModel: "gpt-5.6-mini" },
      } as never,
      customProviders: [
        { id: "relay", name: "Relay", enabled: true, defaultModel: "relay-1" },
      ] as never,
    })
    expect(view.defaultModelFor?.("openai")).toBe("gpt-5.6-mini")
    expect(view.defaultModelFor?.("relay")).toBe("relay-1")
  })
})

describe("resolveTeammateTemperature", () => {
  it("keeps an explicit zero and falls back to the team default", () => {
    expect(resolveTeammateTemperature({ teammate: member({ temperature: 0 }), team: team() })).toBe(
      0
    )
    expect(
      resolveTeammateTemperature({
        teammate: member({}),
        team: team({ defaultTemperature: 0.4 }),
      })
    ).toBe(0.4)
    expect(resolveTeammateTemperature({ teammate: member({}), team: team() })).toBeUndefined()
  })

  it("keeps the lead on its own temperature, never the Team default", () => {
    const squad = team({ defaultTemperature: 0.4 })
    expect(
      resolveTeammateTemperature({ teammate: member({}, "lead"), team: squad })
    ).toBeUndefined()
    expect(
      resolveTeammateTemperature({ teammate: member({ temperature: 0.1 }, "lead"), team: squad })
    ).toBe(0.1)
  })
})

describe("teammateParameterSupport", () => {
  it("says where temperature reaches", () => {
    expect(teammateParameterSupport({ provider: "openai" })).toEqual({
      engine: "ai-sdk",
      temperature: "always",
    })
    expect(teammateParameterSupport({ provider: "anthropic" })).toEqual({
      engine: "claude-agent-sdk",
      temperature: "textOnly",
    })
    expect(teammateParameterSupport({})).toEqual({
      engine: "claude-agent-sdk",
      temperature: "textOnly",
    })
    expect(teammateParameterSupport({ runtime: "codex" })).toEqual({
      engine: "external",
      temperature: "never",
    })
    expect(teammateParameterSupport({ externalPresetId: "claude-code" })).toEqual({
      engine: "external",
      temperature: "never",
    })
  })

  it("sends nothing to a remote worker, which runs on its own settings", () => {
    expect(teammateParameterSupport({ provider: "openai", remote: true })).toEqual({
      engine: "ai-sdk",
      temperature: "remote",
    })
    // An external agent stays external wherever it would run.
    expect(teammateParameterSupport({ runtime: "codex", remote: true }).temperature).toBe("never")
  })
})

describe("teammateCeilingPermissionMode", () => {
  it("caps a member's auto mode at explicit approval and passes the rest through", () => {
    expect(teammateCeilingPermissionMode("auto")).toBe("default")
    expect(teammateCeilingPermissionMode("plan")).toBe("plan")
    expect(teammateCeilingPermissionMode("acceptEdits")).toBe("acceptEdits")
  })
})
