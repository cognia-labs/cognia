const mockPairedHost = jest.fn(() => false)
const mockCreateHostLlmClient = jest.fn(() => ({ complete: jest.fn() }))
jest.mock(
  "./host-llm-client",
  () => ({
    shouldUseHostLlmClient: () => mockPairedHost(),
    createHostLlmClient: (...args: unknown[]) => mockCreateHostLlmClient(...(args as [])),
  }),
  { virtual: true }
)

const mockCreateLlmClient = jest.fn((..._args: unknown[]) => ({ complete: jest.fn() }))

jest.mock("@/lib/twin/distill/llm", () => ({
  createLlmClient: (...args: unknown[]) => mockCreateLlmClient(...(args as [])),
}))

const mockLedgerUtilityCalls = jest.fn()
jest.mock("@/lib/router-fusion/gate/utility-ledger", () => {
  const actual = jest.requireActual("@/lib/router-fusion/gate/utility-ledger")
  return {
    ...actual,
    ledgerUtilityCalls: (...args: unknown[]) => {
      mockLedgerUtilityCalls(...args)
      return actual.ledgerUtilityCalls(...args)
    },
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
import { backgroundCallRefusal, buildRendererLlmClient } from "./renderer-llm-client"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"

/**
 * Exercises the real provider-resolution chain
 * (`createProviderSettingsSnapshot` + `resolveFeatureProvider`); the eventual
 * `createLlmClient` SDK import is lazy, so no network/SDK loads here.
 */

function makeSettings(over: Record<string, unknown> = {}): AppSettings {
  return {
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-4-6",
    providerSettings: { anthropic: { apiKey: "sk-test", enabled: true } },
    ...over,
  } as unknown as AppSettings
}

function makeSession(over: Record<string, unknown> = {}): ChatSession {
  return { id: "s1", ...over } as unknown as ChatSession
}

describe("buildRendererLlmClient", () => {
  beforeEach(() => {
    mockCreateLlmClient.mockClear()
    mockPairedHost.mockReturnValue(false)
    mockCreateHostLlmClient.mockClear()
  })

  it("[ACC:OFF-01] hands back the client it built while the utility ledger is off", () => {
    // Switched off, the ledger seam is a pass-through: a utility call is
    // byte-for-byte the call it was before ADR-0188.
    for (const routerFusion of [{ enabled: false }, { surfaces: { utilityLedger: false } }]) {
      const built = { complete: jest.fn() }
      mockCreateLlmClient.mockReturnValueOnce(built)
      const client = buildRendererLlmClient({
        session: makeSession(),
        appSettings: makeSettings({ routerFusion }),
        featureId: "conversation-title",
      })
      expect(client).toBe(built)
    }
  })

  it("tells of a call an alias bills to a key once a client is built, not when asked why none is", () => {
    // `groq` stands for a plan whose breaker is open.
    setProviderRoutingRuntimeAdapters({
      getCredential: (id) => ({ plan: id === "groq", refused: false }),
      getDeploymentCircuitBreakerState: (key) => (key.startsWith("groq") ? "open" : "closed"),
    })
    try {
      const args = {
        session: makeSession({ model: "mine" }),
        appSettings: makeSettings({
          providerSettings: {
            groq: { enabled: true, apiKey: "FAKE-PLAN" },
            anthropic: { enabled: true, apiKey: "sk-test" },
          },
          modelMappings: [
            {
              id: "m",
              alias: "mine",
              providers: [
                { providerId: "groq", modelId: "llama" },
                { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
              ],
              distribution: "priority",
              enabled: true,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
        featureId: "conversation-title",
      }
      expect(backgroundCallRefusal(args)).toBeNull()
      expect(mockBilling).not.toHaveBeenCalled()
      expect(buildRendererLlmClient(args)).not.toBeNull()
      expect(mockBilling.mock.calls).toEqual([["groq", "anthropic"]])
    } finally {
      resetProviderRoutingRuntimeAdaptersForTesting()
    }
  })

  it("ledgers a utility call by default", () => {
    const built = { complete: jest.fn() }
    mockCreateLlmClient.mockReturnValueOnce(built)
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings(),
      featureId: "conversation-title",
    })
    expect(client).not.toBe(built)
  })

  it("wraps the client for the ledger once the utility switch is on", () => {
    const built = { complete: jest.fn() }
    mockCreateLlmClient.mockReturnValueOnce(built)
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({
        routerFusion: { enabled: true, surfaces: { utilityLedger: true } },
      }),
      featureId: "conversation-title",
    })
    expect(client).not.toBe(built)
    expect(typeof client?.complete).toBe("function")
  })

  it("routes a workflow's own call to the agents/workflows surface, not the utility one", () => {
    const built = { complete: jest.fn() }
    mockCreateLlmClient.mockReturnValueOnce(built)
    // `agentsWorkflows` is off here, so this one is untouched even though the
    // utility switch is on: each surface has its own switch (D36).
    expect(
      buildRendererLlmClient({
        session: makeSession(),
        appSettings: makeSettings({
          routerFusion: {
            enabled: true,
            surfaces: { utilityLedger: true, agentsWorkflows: false },
          },
        }),
        featureId: "workflow-node",
        ledgerSurface: "agentsWorkflows",
      })
    ).toBe(built)
  })

  it("attributes a call to its session's workspace unless the caller names one", () => {
    const bindingOf = () =>
      (mockLedgerUtilityCalls.mock.calls.at(-1)?.[1] as { binding: { workspaceId: unknown } })
        .binding
    buildRendererLlmClient({
      session: makeSession({ projectId: "ws-session" }),
      appSettings: makeSettings(),
      featureId: "goal-judge",
    })
    expect(bindingOf()).toMatchObject({ workspaceId: "ws-session", surface: "utilityLedger" })

    buildRendererLlmClient({
      session: makeSession({ projectId: "ws-session" }),
      appSettings: makeSettings(),
      featureId: "plan-refine",
      ledgerSurface: "agentsWorkflows",
      workspaceId: "ws-workflow",
    })
    expect(bindingOf()).toMatchObject({
      workspaceId: "ws-workflow",
      surface: "agentsWorkflows",
      origin: "workflow",
    })

    // An explicit null is an answer: attribute none, whatever the session says.
    buildRendererLlmClient({
      session: makeSession({ projectId: "ws-session" }),
      appSettings: makeSettings(),
      featureId: "x",
      workspaceId: null,
    })
    expect(bindingOf().workspaceId).toBeNull()

    buildRendererLlmClient({ session: null, appSettings: makeSettings(), featureId: "radar" })
    expect(bindingOf().workspaceId).toBeNull()
  })

  it("returns null when appSettings is missing", () => {
    expect(
      buildRendererLlmClient({ session: makeSession(), appSettings: null, featureId: "f" })
    ).toBeNull()
    expect(
      buildRendererLlmClient({ session: makeSession(), appSettings: undefined, featureId: "f" })
    ).toBeNull()
  })

  it("still builds a client when the app default belongs to an external agent", () => {
    // The marker names no provider, so `providerId` used to resolve to nothing
    // and this factory returned null for every renderer-side feature
    // (conversation titles, timeline labels, the /goal judge) as long as the
    // app default pointed at an agent. And `commandcode/...` is that agent's
    // vocabulary: sending it to a provider base URL is a guaranteed 4xx.
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({
        defaultModel: "commandcode/meta/muse-spark-1.3-contributor",
        defaultProvider: externalAgentProviderId("pi-rpc"),
        providerSettings: {
          anthropic: { apiKey: "sk-test", enabled: true, defaultModel: "claude-sonnet-4-6" },
        },
      }),
      featureId: "conversation-title",
    })

    expect(client).not.toBeNull()
    // Asserted on a real call, not vacuously over an empty list.
    expect(mockCreateLlmClient).toHaveBeenCalledTimes(1)
    const arg = mockCreateLlmClient.mock.calls[0][0] as unknown as {
      model?: string
      provider?: string
    }
    expect(arg.model).toBe("claude-sonnet-4-6")
    expect(arg.provider).not.toContain("cognia:external-agent")
  })

  it("ignores an external-agent session override rather than resolving nothing", () => {
    // An external-agent conversation still wants a title. The row's marker is a
    // lane stamp, so a renderer-side utility call falls through to the app
    // default (here anthropic) instead of failing to resolve a provider.
    const client = buildRendererLlmClient({
      session: makeSession({
        providerOverride: externalAgentProviderId("pi-rpc"),
        model: "commandcode/meta/muse-spark-1.3-contributor",
      }),
      appSettings: makeSettings(),
      featureId: "conversation-title",
    })

    expect(client).not.toBeNull()
    const arg = mockCreateLlmClient.mock.calls[0][0] as unknown as { model?: string }
    expect(arg.model).not.toBe("commandcode/meta/muse-spark-1.3-contributor")
  })

  it("builds a client when the default provider resolves with a key", () => {
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings(),
      featureId: "conversation-title",
    })
    expect(client).not.toBeNull()
    expect(typeof client?.complete).toBe("function")
  })

  it("returns null when the resolved provider has no renderer key", () => {
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({ providerSettings: {} }),
      featureId: "f",
    })
    expect(client).toBeNull()
  })

  it("returns null for a keyless call bound for the vendor's own API", () => {
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({
        defaultProvider: "openai",
        providerSettings: { openai: { enabled: true, defaultModel: "gpt" } },
      }),
      featureId: "f",
    })
    expect(client).toBeNull()
  })

  // A local engine needs no key; the utility rail used to return null for it
  // while the main chat served it.
  it("builds a keyless client for a local engine", () => {
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({
        defaultProvider: "ollama",
        providerSettings: { ollama: { enabled: true, defaultModel: "llama" } },
      }),
      featureId: "conversation-title",
    })
    expect(client).not.toBeNull()
    expect(mockCreateLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "ollama",
        protocol: "openai",
        baseURL: "http://localhost:11434/v1",
      })
    )
    expect(mockCreateLlmClient.mock.calls[0][0]).not.toHaveProperty("apiKey")
  })

  it("keeps the provider identity and static headers the main chat uses", () => {
    buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({
        defaultProvider: "commandcode",
        providerSettings: {
          commandcode: {
            enabled: true,
            apiKey: "sk-cc",
            defaultModel: "claude-sonnet-5",
            customHeaders: { "x-tenant-id": "acme" },
          },
        },
      }),
      featureId: "conversation-title",
    })
    expect(mockCreateLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "commandcode",
        apiKey: "sk-cc",
        headers: { "x-tenant-id": "acme" },
      })
    )
  })

  it("lets a paired Host fill a key the renderer does not hold", () => {
    mockPairedHost.mockReturnValue(true)
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({
        defaultProvider: "deepseek",
        providerSettings: { deepseek: { enabled: true, defaultModel: "deepseek-chat" } },
      }),
      featureId: "conversation-title",
    })
    expect(client).not.toBeNull()
    expect(mockCreateHostLlmClient).toHaveBeenCalled()
    expect(mockCreateHostLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "deepseek",
        baseURL: "https://api.deepseek.com/v1",
        apiKey: undefined,
      }),
      "conversation-title"
    )
    expect(mockCreateLlmClient).not.toHaveBeenCalled()
  })

  it("still rejects a disabled provider on a paired Host", () => {
    mockPairedHost.mockReturnValue(true)
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings({
        defaultProvider: "deepseek",
        providerSettings: { deepseek: { enabled: false, defaultModel: "deepseek-chat" } },
      }),
      featureId: "conversation-title",
    })
    expect(client).toBeNull()
    expect(mockCreateHostLlmClient).not.toHaveBeenCalled()
    expect(mockCreateLlmClient).not.toHaveBeenCalled()
  })

  it("returns null when no model can be determined", () => {
    const client = buildRendererLlmClient({
      session: makeSession({ model: undefined }),
      appSettings: makeSettings({
        defaultModel: undefined,
        defaultProvider: "mine",
        customProviders: [
          { id: "mine", name: "Mine", baseURL: "https://llm.example.com/v1", apiKey: "k" },
        ],
      }),
      featureId: "f",
    })
    expect(client).toBeNull()
  })

  it("honors the explicit provider + model override", () => {
    const settings = makeSettings({
      providerSettings: {
        anthropic: { apiKey: "sk-a", enabled: true },
        openai: { apiKey: "sk-o", enabled: true },
      },
    })
    const client = buildRendererLlmClient({
      session: makeSession({ model: "gpt-x" }),
      appSettings: settings,
      featureId: "timeline-label",
      providerOverride: "openai",
      modelOverride: "gpt-label",
    })
    expect(client).not.toBeNull()
  })

  it("forwards a resolved provider apiFlavor into createLlmClient", () => {
    const settings = makeSettings({
      defaultProvider: "openai",
      defaultModel: undefined,
      providerSettings: {
        openai: {
          apiKey: "sk-o",
          baseURL: "https://gateway.example/v1",
          defaultModel: "gpt-proxy",
          enabled: true,
          apiFlavor: "responses",
        },
      },
    })

    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: settings,
      featureId: "timeline-label",
    })

    expect(client).not.toBeNull()
    expect(mockCreateLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        model: "gpt-proxy",
        baseURL: "https://gateway.example/v1",
        apiFlavor: "responses",
      })
    )
  })

  it("allows Azure renderer utility clients and forwards apiFlavor", () => {
    const settings = makeSettings({
      defaultProvider: "azure",
      defaultModel: undefined,
      providerSettings: {
        azure: {
          apiKey: "sk-azure",
          baseURL: "https://example.openai.azure.com",
          defaultModel: "gpt-5",
          enabled: true,
          apiFlavor: "responses",
        },
      },
    })

    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: settings,
      featureId: "conversation-title",
    })

    expect(client).not.toBeNull()
    expect(mockCreateLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "azure",
        model: "gpt-5",
        baseURL: "https://example.openai.azure.com",
        apiFlavor: "responses",
      })
    )
  })

  it("returns null when the override provider is unconfigured", () => {
    const client = buildRendererLlmClient({
      session: makeSession(),
      appSettings: makeSettings(),
      featureId: "f",
      providerOverride: "ghost",
    })
    expect(client).toBeNull()
  })

  it('treats a session model of "auto" as unset — the placeholder is not a model id', () => {
    // The send path resolves "auto" through the routing engine; a renderer-side
    // utility call has no engine, so forwarding "auto" verbatim would hand a
    // provider a model it does not have.
    const client = buildRendererLlmClient({
      session: makeSession({ model: "auto" }),
      appSettings: makeSettings(),
      featureId: "conversation-title",
    })
    expect(client).not.toBeNull()
    const arg = mockCreateLlmClient.mock.calls[0][0] as unknown as { model?: string }
    expect(arg.model).toBe("claude-sonnet-4-6")
  })

  it("sends the model an enabled mapping alias stands for, and a disabled one as a real id", () => {
    const mappings = [
      {
        id: "m1",
        alias: "fast",
        providers: [{ providerId: "anthropic", modelId: "claude-haiku-4-5" }],
        distribution: "priority",
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "m2",
        alias: "slow-alias",
        providers: [{ providerId: "anthropic", modelId: "claude-x" }],
        distribution: "priority",
        enabled: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    const settings = makeSettings({ modelMappings: mappings })

    buildRendererLlmClient({
      session: makeSession({ model: "fast" }),
      appSettings: settings,
      featureId: "f",
    })
    let arg = mockCreateLlmClient.mock.calls.at(-1)?.[0] as unknown as { model?: string }
    expect(arg.model).toBe("claude-haiku-4-5")

    // A DISABLED alias name is not a routing placeholder: if a session carries
    // it, it is a concrete (if unusual) model id and stays verbatim.
    buildRendererLlmClient({
      session: makeSession({ model: "slow-alias" }),
      appSettings: settings,
      featureId: "f",
    })
    arg = mockCreateLlmClient.mock.calls.at(-1)?.[0] as unknown as { model?: string }
    expect(arg.model).toBe("slow-alias")
  })
})

describe("the data policy", () => {
  beforeEach(() => {
    mockCreateLlmClient.mockClear()
    mockPairedHost.mockReturnValue(false)
  })

  const localOnly = { autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } } }

  it("builds no client for a cloud default under a local-only policy, and says why", () => {
    const args = {
      session: makeSession(),
      appSettings: makeSettings(localOnly),
      featureId: "conversation-title",
    }
    expect(buildRendererLlmClient(args)).toBeNull()
    expect(mockCreateLlmClient).not.toHaveBeenCalled()
    expect(backgroundCallRefusal(args)).toBe("data-policy")
  })

  it("does not bind the provider the user named for the feature", () => {
    const args = {
      session: makeSession(),
      appSettings: makeSettings(localOnly),
      featureId: "conversation-title",
      providerOverride: "anthropic",
    }
    expect(buildRendererLlmClient(args)).not.toBeNull()
    expect(backgroundCallRefusal(args)).toBeNull()
  })
})

it("books a substituted call to the provider it runs on", () => {
  mockPairedHost.mockReturnValue(false)
  buildRendererLlmClient({
    session: makeSession(),
    appSettings: makeSettings({
      autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
      providerSettings: {
        anthropic: { apiKey: "sk-test", enabled: true },
        ollama: { enabled: true, defaultModel: "llama3.2" },
      },
      modelMappings: [
        {
          id: "m1",
          alias: "fast",
          providers: [{ providerId: "ollama", modelId: "llama3.2" }],
          distribution: "priority",
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
    featureId: "conversation-title",
    role: "utility",
  })
  expect(mockCreateLlmClient).toHaveBeenLastCalledWith(
    expect.objectContaining({ provider: "ollama", model: "llama3.2" })
  )
  expect(mockLedgerUtilityCalls.mock.calls.at(-1)?.[1]).toMatchObject({
    binding: { providerId: "ollama", modelId: "llama3.2" },
  })
})

it("routes paired utility calls through Host with the exact resolved credentials", () => {
  mockPairedHost.mockReturnValue(true)
  const client = buildRendererLlmClient({
    session: makeSession(),
    featureId: "composer-followups",
    appSettings: makeSettings({
      defaultProvider: "openai",
      defaultModel: undefined,
      providerSettings: {
        openai: {
          enabled: true,
          apiKey: "private-test-key",
          baseURL: "http://127.0.0.1:8787/v1",
          defaultModel: "gpt-5.6-luna",
          apiFlavor: "chat",
          customHeaders: { "X-Tenant": "one" },
        },
      },
    }),
  })
  expect(client).not.toBeNull()
  expect(mockCreateLlmClient).not.toHaveBeenCalled()
  expect(mockCreateHostLlmClient).toHaveBeenCalledWith(
    expect.objectContaining({
      providerId: "openai",
      model: "gpt-5.6-luna",
      apiKey: "private-test-key",
      baseURL: "http://127.0.0.1:8787/v1",
      apiFlavor: "chat",
      headers: { "X-Tenant": "one" },
    }),
    "composer-followups"
  )
})
