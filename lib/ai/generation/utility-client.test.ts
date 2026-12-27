import { cheapestModelOf } from "@/lib/ai/background-model"
import { buildUtilityLlmClient, utilityCallRefusal } from "./utility-client"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"

const createLlmClientMock = jest.fn((config: unknown) => ({
  __config: config,
  complete: jest.fn(),
}))

jest.mock("@/lib/twin/distill/llm", () => ({
  createLlmClient: (config: unknown) => createLlmClientMock(config),
}))

const buildRendererSpy = jest.fn()
jest.mock("@/lib/ai/renderer-llm-client", () => {
  const actual = jest.requireActual("@/lib/ai/renderer-llm-client")
  return {
    ...actual,
    buildRendererLlmClient: (args: unknown) => {
      buildRendererSpy(args)
      return actual.buildRendererLlmClient(args)
    },
  }
})

function appSettings(partial: Record<string, unknown> = {}): AppSettings {
  return {
    id: "singleton",
    alwaysAllowTools: [],
    builtinTools: {},
    ...partial,
  } as unknown as AppSettings
}

beforeEach(() => createLlmClientMock.mockClear())

describe("buildUtilityLlmClient", () => {
  it("returns null when appSettings is missing", () => {
    expect(
      buildUtilityLlmClient({ session: null, appSettings: null, featureId: "title" })
    ).toBeNull()
  })

  it("returns null when the provider is not configured", () => {
    const result = buildUtilityLlmClient({
      session: null,
      appSettings: appSettings({ defaultProvider: "openai" }),
      featureId: "title",
    })
    expect(result).toBeNull()
    expect(createLlmClientMock).not.toHaveBeenCalled()
  })

  it("calls a keyless endpoint the user configured, as the chat does, with no key", () => {
    const result = buildUtilityLlmClient({
      session: null,
      appSettings: appSettings({
        defaultProvider: "openai",
        providerSettings: { openai: { baseURL: "http://local", defaultModel: "house-model" } },
      }),
      featureId: "title",
    })
    expect(result).not.toBeNull()
    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: "http://local", model: "house-model" })
    )
    expect(createLlmClientMock.mock.calls[0][0]).not.toHaveProperty("apiKey")
  })

  it("runs on the provider's cheapest current model when nothing is set for the feature", () => {
    const settings = appSettings({
      defaultProvider: "openai",
      providerSettings: { openai: { apiKey: "sk-1", defaultModel: "gpt-4o" } },
    })
    const cheap = cheapestModelOf("openai", settings)
    expect(cheap).toBeTruthy()
    expect(cheap).not.toBe("gpt-4o")
    for (const session of [null, { model: "expensive", providerOverride: "openai" }]) {
      buildUtilityLlmClient({
        session: session as ChatSession | null,
        appSettings: settings,
        featureId: "title",
      })
      expect(createLlmClientMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider: "openai", model: cheap, apiKey: "sk-1" })
      )
    }
  })

  it("runs another role on the conversation's own model", () => {
    buildUtilityLlmClient({
      session: { model: "gpt-5", providerOverride: "openai" } as ChatSession,
      appSettings: appSettings({ providerSettings: { openai: { apiKey: "sk-1" } } }),
      role: "plan",
      featureId: "plan-refine",
    })
    expect(createLlmClientMock).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-5" }))
  })

  it("override model beats the cheap preference", () => {
    buildUtilityLlmClient({
      session: { providerOverride: "anthropic", model: "claude-x" } as ChatSession,
      appSettings: appSettings({
        defaultProvider: "openai",
        defaultModel: "gpt-4o-mini",
        providerSettings: {
          openai: { apiKey: "sk-1" },
          anthropic: { apiKey: "sk-ant" },
        },
      }),
      override: { providerOverride: "anthropic", model: "claude-haiku-4-5" },
      featureId: "title",
    })
    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-haiku-4-5",
        apiKey: "sk-ant",
      })
    )
  })

  it("does not inject cheap preference when override.model is set", () => {
    buildUtilityLlmClient({
      session: null,
      appSettings: appSettings({
        defaultProvider: "openai",
        providerSettings: { openai: { apiKey: "sk-1", defaultModel: "gpt-4o" } },
      }),
      override: { model: "custom-model" },
      featureId: "title",
    })
    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: "custom-model" })
    )
  })

  it("runs a provider override without a model on that provider's default, not the session's", () => {
    buildUtilityLlmClient({
      session: { providerOverride: "openai", model: "gpt-4o" } as ChatSession,
      appSettings: appSettings({
        providerSettings: {
          openai: { apiKey: "sk-1" },
          deepseek: { apiKey: "sk-ds", defaultModel: "deepseek-v4-pro" },
        },
      }),
      override: { providerOverride: "deepseek" },
      featureId: "title",
    })
    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "deepseek",
        model: "deepseek-v4-pro",
        baseURL: "https://api.deepseek.com/v1",
        apiKey: "sk-ds",
      })
    )
  })

  it("stays on the session's model when nothing says which one is cheap", () => {
    buildUtilityLlmClient({
      session: { model: "session-model", providerOverride: "custom-llm" } as ChatSession,
      appSettings: appSettings({
        customProviders: [
          {
            id: "custom-llm",
            name: "Custom",
            baseURL: "https://llm.example.com/v1",
            apiKey: "sk-custom",
            defaultModel: "llm-v1",
          },
        ],
      }),
      featureId: "label",
    })
    expect(createLlmClientMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "custom-llm", model: "session-model" })
    )
  })

  it("builds nothing for a custom provider without an address", () => {
    buildUtilityLlmClient({
      session: null,
      appSettings: appSettings({
        defaultProvider: "custom-llm",
        customProviders: [
          { id: "custom-llm", name: "Custom", baseURL: "", apiKey: "sk-custom", defaultModel: "m" },
        ],
      }),
      featureId: "label",
    })
    expect(createLlmClientMock).not.toHaveBeenCalled()
  })

  it("builds nothing the data policy rules out, and tells it apart from a missing key", () => {
    const providerSettings = { openai: { apiKey: "sk-1" }, anthropic: { enabled: false } }
    const blocked = {
      session: null,
      appSettings: appSettings({
        defaultProvider: "openai",
        providerSettings,
        autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
      }),
      featureId: "title",
    }
    expect(buildUtilityLlmClient(blocked)).toBeNull()
    expect(utilityCallRefusal(blocked)).toBe("data-policy")
    expect(
      utilityCallRefusal({
        ...blocked,
        appSettings: appSettings({ defaultProvider: "openai", providerSettings: { openai: {} } }),
      })
    ).toBe("not-configured")
  })
})

describe("buildUtilityLlmClient ledger attribution", () => {
  it("forwards the Router + Fusion surface, origin and workspace only when given", () => {
    const settings = appSettings({
      defaultProvider: "openai",
      providerSettings: { openai: { apiKey: "sk-1" } },
    })
    buildUtilityLlmClient({ session: null, appSettings: settings, featureId: "title" })
    expect(buildRendererSpy.mock.calls.at(-1)?.[0]).not.toHaveProperty("workspaceId")
    expect(buildRendererSpy.mock.calls.at(-1)?.[0]).not.toHaveProperty("ledgerSurface")

    buildUtilityLlmClient({
      session: null,
      appSettings: settings,
      featureId: "scheduler-plan-replan",
      ledgerSurface: "agentsWorkflows",
      ledgerOrigin: "agent",
      workspaceId: "ws-1",
    })
    expect(buildRendererSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      ledgerSurface: "agentsWorkflows",
      ledgerOrigin: "agent",
      workspaceId: "ws-1",
    })
  })
})

it("does not invent a cheap public model for an OpenAI-compatible relay", () => {
  const settings = appSettings({
    defaultProvider: "openai",
    providerSettings: {
      openai: {
        apiKey: "relay-key",
        baseURL: "http://127.0.0.1:8787/v1",
        defaultModel: "gpt-5.6-luna",
      },
    },
  })
  buildUtilityLlmClient({ session: null, appSettings: settings, featureId: "composer-followups" })
  expect(createLlmClientMock).toHaveBeenCalledWith(
    expect.objectContaining({ model: "gpt-5.6-luna" })
  )
})
