import type { Character, ChatSession } from "@cognia/agent-config-types"

import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { getBuiltInProviderDefaultModel } from "@cognia/provider-types/built-in-provider-catalog"
import {
  estimateKeyOf,
  resolveSessionModelIdentity,
  sessionAgentLane,
  sessionModelLabels,
} from "./session-model-identity"

function session(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "s1",
    title: "s1",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as ChatSession
}

const names = (id: string) => ({ "claude-code": "Claude Code", kimi: "Kimi Code" })[id]

describe("sessionAgentLane", () => {
  it("trusts this device's own record first", () => {
    expect(
      sessionAgentLane(
        session({ engineSession: { engine: "external", agentId: "kimi", nativeId: "x" } }),
        {
          sessionRuntimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
          defaultRuntimeRef: { kind: "external", agentId: "codex" },
        }
      )
    ).toBeNull()
  })

  /**
   * A conversation started on the desktop recorded no lane on the phone. Its
   * synced agent link says more about it than the phone's default.
   */
  it("keeps retained links and legacy markers from overriding the next-turn runtime", () => {
    expect(
      sessionAgentLane(
        session({ engineSession: { engine: "external", agentId: "kimi", nativeId: "x" } }),
        {
          defaultRuntimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
        }
      )
    ).toBeNull()
    expect(
      sessionAgentLane(session({ providerOverride: externalAgentProviderId("kimi") }), {
        defaultRuntimeRef: { kind: "external", agentId: "codex" },
      })
    ).toEqual({ agentId: "codex" })
  })

  it("falls back to what the next turn would run on, like the composer chip", () => {
    expect(
      sessionAgentLane(session(), {
        defaultRuntimeRef: {
          kind: "host",
          configId: "cfg-1",
          revision: "r",
          lifecycleGeneration: 1,
          name: "Host Claude Code",
        },
      })
    ).toEqual({ agentId: "cfg-1", name: "Host Claude Code" })
    expect(
      sessionAgentLane(session(), {
        defaultRuntimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
      })
    ).toBeNull()
  })
})

describe("resolveSessionModelIdentity + sessionModelLabels", () => {
  it("does not display an external Agent's old app default on the builtin lane", () => {
    expect(
      resolveSessionModelIdentity(session(), {
        defaultRuntimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
        defaultProvider: externalAgentProviderId("kimi"),
        defaultModel: "kimi-native-model",
      })
    ).toEqual({
      lane: "builtin",
      modelId: getBuiltInProviderDefaultModel("anthropic"),
      providerId: "anthropic",
    })
  })

  it("keeps the built-in chain: conversation, then agent, then profile", () => {
    const character = { model: "gpt-5.6", providerId: "openai" } as Character
    expect(resolveSessionModelIdentity(session(), { character })).toEqual({
      lane: "builtin",
      modelId: "gpt-5.6",
      providerId: "openai",
    })
    expect(
      resolveSessionModelIdentity(
        session({ model: "claude-sonnet-5", providerOverride: "anthropic" }),
        {
          character,
        }
      )
    ).toMatchObject({ modelId: "claude-sonnet-5", providerId: "anthropic" })
    expect(resolveSessionModelIdentity(session(), { defaultModel: "gpt-5.6" })).toEqual({
      lane: "builtin",
      modelId: "gpt-5.6",
    })
  })

  it("names the built-in default and its provider only when nothing else is configured", () => {
    expect(resolveSessionModelIdentity(session(), {})).toEqual({
      lane: "builtin",
      modelId: getBuiltInProviderDefaultModel("anthropic"),
      providerId: "anthropic",
    })
  })

  /**
   * A paired phone never has `defaultProvider` (desktop-only in settings
   * sync). The shared default model used to be named as Anthropic's.
   */
  it("does not invent a provider for a synced default model", () => {
    const identity = resolveSessionModelIdentity(session(), { defaultModel: "gpt-5.6" })
    expect(identity).not.toHaveProperty("providerId")
    const labels = sessionModelLabels(identity)
    expect(labels.provider).toBeUndefined()
    // Still a friendly name, found by scanning the catalog.
    expect(labels.model).not.toBe("gpt-5.6")
  })

  /** The bug: every agent conversation read "Claude Sonnet 5". */
  it("names the agent, not the built-in default, for an agent on its own model", () => {
    const identity = resolveSessionModelIdentity(
      session({ engineSession: { engine: "external", agentId: "kimi", nativeId: "native-1" } }),
      {
        sessionRuntimeRef: { kind: "external", agentId: "kimi" },
        defaultModel: "claude-sonnet-5",
        agentNameOf: names,
      }
    )
    expect(identity).toEqual({ lane: "agent", agentId: "kimi", agentName: "Kimi Code" })
    expect(sessionModelLabels(identity)).toEqual({ model: "Kimi Code", provider: "Kimi Code" })
  })

  it("names the agent's own model when the conversation picked one", () => {
    const identity = resolveSessionModelIdentity(
      session({
        externalAgentModels: { "claude-code": { kind: "native", modelId: "claude-sonnet-5" } },
      }),
      { sessionRuntimeRef: { kind: "external", agentId: "claude-code" }, agentNameOf: names }
    )
    expect(identity).toMatchObject({ lane: "agent", modelId: "claude-sonnet-5" })
    expect(identity).not.toHaveProperty("providerId")
    expect(sessionModelLabels(identity)).toEqual({
      model: "Claude Sonnet 5",
      provider: "Claude Code",
    })
  })

  it("names a Cognia model the agent runs through the gateway, with its provider", () => {
    const identity = resolveSessionModelIdentity(
      session({
        externalAgentModels: {
          kimi: { kind: "cognia", binding: { providerId: "openai", modelId: "gpt-5.6" } },
        },
      }),
      { sessionRuntimeRef: { kind: "external", agentId: "kimi" }, agentNameOf: names }
    )
    expect(identity).toMatchObject({ lane: "agent", modelId: "gpt-5.6", providerId: "openai" })
    expect(sessionModelLabels(identity).provider).not.toBe("Kimi Code")
  })

  it("never reads the built-in lane's model as an agent's", () => {
    // `session.model` without the agent's marker is a built-in pick left over
    // from an earlier turn. The agent runs its own default.
    const identity = resolveSessionModelIdentity(session({ model: "claude-opus-4-8" }), {
      sessionRuntimeRef: { kind: "external", agentId: "kimi" },
    })
    expect(identity).toEqual({ lane: "agent", agentId: "kimi" })
    // An agent this device has no name for says nothing rather than guessing.
    expect(sessionModelLabels(identity)).toEqual({})
  })

  it("uses a host-owned agent's name from the ref", () => {
    const identity = resolveSessionModelIdentity(session(), {
      sessionRuntimeRef: {
        kind: "host",
        configId: "cfg-1",
        revision: "r",
        lifecycleGeneration: 1,
        name: "Host Codex",
      },
    })
    expect(sessionModelLabels(identity)).toEqual({ model: "Host Codex", provider: "Host Codex" })
  })

  it("ignores a stale agent marker on a conversation this device runs built-in", () => {
    const identity = resolveSessionModelIdentity(
      session({ model: "kimi-k2", providerOverride: externalAgentProviderId("kimi") }),
      {
        sessionRuntimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
        defaultModel: "gpt-5.6",
        defaultProvider: "openai",
      }
    )
    expect(identity).toEqual({ lane: "builtin", modelId: "gpt-5.6", providerId: "openai" })
  })
})

describe("persisted runtimeRef, agentDefaultOf, and autoRouting", () => {
  it("reads persisted session.runtimeRef before falling back to defaultRuntimeRef", () => {
    const identity = resolveSessionModelIdentity(
      {
        id: "s-persisted",
        title: "t",
        createdAt: 1,
        updatedAt: 1,
        runtimeRef: { kind: "external", agentId: "codex" },
        externalAgentModels: { codex: { kind: "native", modelId: "o4-mini" } },
      },
      {
        defaultRuntimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
        defaultModel: "claude-sonnet-5",
        defaultProvider: "anthropic",
      }
    )
    expect(identity).toMatchObject({ lane: "agent", agentId: "codex", modelId: "o4-mini" })
  })

  it("uses agentDefaultOf for external agents with a configured Cognia binding", () => {
    const identity = resolveSessionModelIdentity(
      {
        id: "s-agent-default",
        title: "t",
        createdAt: 1,
        updatedAt: 1,
        runtimeRef: { kind: "external", agentId: "pi-1" },
      },
      {
        agentDefaultOf: (id) =>
          id === "pi-1" ? { providerId: "openai", modelId: "gpt-5.4" } : undefined,
      }
    )
    expect(identity).toMatchObject({
      lane: "agent",
      agentId: "pi-1",
      modelId: "gpt-5.4",
      providerId: "openai",
    })
  })

  it("strips disabled auto and surfaces enabled default auto on built-in lane", () => {
    const disabled = resolveSessionModelIdentity(
      { id: "s-auto-off", title: "t", createdAt: 1, updatedAt: 1, model: "auto" },
      {
        defaultModel: "gpt-5.4",
        defaultProvider: "openai",
        autoRouting: { enabled: false, defaultSelection: "manual" } as never,
      }
    )
    expect(disabled).toEqual({ lane: "builtin", modelId: "gpt-5.4", providerId: "openai" })

    const enabledDefault = resolveSessionModelIdentity(
      { id: "s-auto-on", title: "t", createdAt: 1, updatedAt: 1 },
      {
        defaultModel: "gpt-5.4",
        defaultProvider: "openai",
        autoRouting: { enabled: true, defaultSelection: "auto" } as never,
      }
    )
    expect(enabledDefault).toEqual({ lane: "builtin", modelId: "auto" })
  })

  it("uses the pinned provider's default model rather than Anthropic's when model is unset", () => {
    const identity = resolveSessionModelIdentity(
      { id: "s-oai-pin", title: "t", createdAt: 1, updatedAt: 1 },
      {
        character: { providerId: "openai" } as never,
        defaultModel: "claude-sonnet-4-6",
        defaultProvider: "anthropic",
        autoRouting: { enabled: false, defaultSelection: "manual" } as never,
      }
    )
    expect(identity.lane).toBe("builtin")
    if (identity.lane === "builtin") {
      expect(identity.providerId).toBe("openai")
      expect(identity.modelId).toBeTruthy()
      expect(identity.modelId).not.toMatch(/^claude/)
    }

    // Same invariant when `autoRouting` is omitted (pre-hydration or phone callers).
    const noAutoRouting = resolveSessionModelIdentity(
      { id: "s-oai-no-auto", title: "t", createdAt: 1, updatedAt: 1 },
      {
        character: { providerId: "openai" } as never,
        defaultModel: "claude-sonnet-4-6",
        defaultProvider: "anthropic",
      }
    )
    expect(noAutoRouting.lane).toBe("builtin")
    if (noAutoRouting.lane === "builtin") {
      expect(noAutoRouting.providerId).toBe("openai")
      expect(noAutoRouting.modelId).toBeTruthy()
      expect(noAutoRouting.modelId).not.toMatch(/^claude/)
    }
  })

  it("uses configured custom-provider defaults and never fabricates an Anthropic model for unknown custom providers", () => {
    const withCustom = resolveSessionModelIdentity(
      { id: "s-custom", title: "t", createdAt: 1, updatedAt: 1 },
      {
        character: { providerId: "my-gateway" } as never,
        defaultModel: "claude-sonnet-4-6",
        defaultProvider: "anthropic",
        customProviders: [
          { id: "my-gateway", name: "My Gateway", enabled: true, defaultModel: "gw-model-1" },
        ] as never,
      }
    )
    expect(withCustom).toEqual({
      lane: "builtin",
      providerId: "my-gateway",
      modelId: "gw-model-1",
    })

    const withoutCustom = resolveSessionModelIdentity(
      { id: "s-custom-unknown", title: "t", createdAt: 1, updatedAt: 1 },
      {
        character: { providerId: "my-gateway" } as never,
        defaultModel: "claude-sonnet-4-6",
        defaultProvider: "anthropic",
      }
    )
    expect(withoutCustom).toEqual({
      lane: "builtin",
      providerId: "my-gateway",
    })
  })

  it("names the one provider that can run when no default is saved, as the chip does", () => {
    expect(
      resolveSessionModelIdentity(session(), {
        derivedDefault: {
          soleEligibleDefault: { provider: "openai", model: "gpt-5.4" },
          unsetDefaultRuns: true,
          anyReady: true,
          needsSetup: new Set(),
        },
      })
    ).toEqual({ lane: "builtin", modelId: "gpt-5.4", providerId: "openai" })
  })

  it("names nothing while no provider can run", () => {
    expect(
      resolveSessionModelIdentity(session(), {
        derivedDefault: {
          soleEligibleDefault: null,
          unsetDefaultRuns: false,
          anyReady: false,
          needsSetup: new Set(),
        },
      })
    ).toEqual({ lane: "builtin" })
  })

  it("names the model the conversation's mode brings, below the conversation's own", () => {
    const context = {
      defaultModel: "claude-sonnet-5",
      defaultProvider: "anthropic",
      character: { model: "deepseek-chat", providerId: "deepseek" },
      modeModelOf: () => ({ model: "gpt-5.4", provider: "openrouter" }),
    }
    expect(resolveSessionModelIdentity(session(), context)).toEqual({
      lane: "builtin",
      modelId: "gpt-5.4",
      providerId: "openrouter",
    })
    expect(
      resolveSessionModelIdentity(session({ model: "gpt-4o", providerOverride: "openai" }), context)
    ).toMatchObject({ modelId: "gpt-4o", providerId: "openai" })
  })

  it("finds the provider of a model saved without one", () => {
    const context = {
      defaultProvider: "openai",
      providerSettings: {
        openai: { enabled: true, apiKey: "sk-x" },
        anthropic: { enabled: true, apiKey: "sk-y" },
      } as never,
    }
    const identity = resolveSessionModelIdentity(
      session({ model: getBuiltInProviderDefaultModel("anthropic") }),
      context
    )
    expect(identity).toMatchObject({ providerId: "anthropic" })
  })

  it("labels a custom provider and its model with the names the user gave them", () => {
    const customProviders = [
      {
        id: "gw-1",
        name: "Team gateway",
        enabled: true,
        defaultModel: "prod",
        customModelMetadata: { prod: { name: "Production model" } },
      },
    ] as never
    const identity = resolveSessionModelIdentity(
      session({ model: "prod", providerOverride: "gw-1" }),
      { customProviders }
    )
    expect(sessionModelLabels(identity, { customProviders })).toEqual({
      model: "Production model",
      provider: "Team gateway",
    })
  })
})

describe("estimateKeyOf", () => {
  it("keys a built-in run by its pair, and Auto by no model", () => {
    expect(estimateKeyOf({ lane: "builtin", modelId: "gpt-4o", providerId: "openai" })).toEqual({
      model: "gpt-4o",
      providerId: "openai",
    })
    expect(estimateKeyOf({ lane: "builtin", modelId: "auto" })).toEqual({
      model: null,
      providerId: null,
    })
  })

  it("keys an agent's run by the agent, even on a Cognia model", () => {
    expect(
      estimateKeyOf({ lane: "agent", agentId: "kimi", modelId: "gpt-4o", providerId: "openai" })
    ).toEqual({ model: "gpt-4o", providerId: externalAgentProviderId("kimi") })
  })
})
