import type { GatewayRoutingSnapshot } from "@/types/gateway"

const remoteMock = jest.fn()
const remoteAcquireMock = jest.fn()
const accountListeners = new Set<(next: typeof accountState, prior: typeof accountState) => void>()
const settingsListeners = new Set<
  (next: typeof settingsState, prior: typeof settingsState) => void
>()
jest.mock("@/lib/tauri/transport-routing", () => ({ getActiveRemoteTransport: () => remoteMock() }))
jest.mock("./remote-task-lease", () => ({
  captureRemoteGatewayTarget: () => ({ target: {}, assertCurrent: jest.fn() }),
  acquireRemoteTaskLease: (...args: unknown[]) => remoteAcquireMock(...args),
}))
const flagMock = jest.fn()
jest.mock("@/lib/ai/agent/execution/feature-flags", () => ({
  isAgentExecutionFlagEnabled: (...args: unknown[]) => flagMock(...args),
}))

const configMock = jest.fn()
const statusMock = jest.fn()
const mintMock = jest.fn()
const prepareLocalTaskMock = jest.fn()
const releaseLocalTaskMock = jest.fn()
const pushMock = jest.fn()
const revokeMock = jest.fn()
const startMock = jest.fn()
jest.mock("@/lib/tauri/gateway", () => ({
  gatewayGetStatus: () => statusMock(),
  gatewayGetConfig: () => configMock(),
  gatewayStart: () => startMock(),
  gatewayPrepareLocalTask: (req: { mint: unknown }) => prepareLocalTaskMock(req),
  gatewayReleaseLocalTask: (...args: unknown[]) => releaseLocalTaskMock(...args),
  gatewayPushSnapshot: (...args: unknown[]) => pushMock(...args),
  gatewayRevokeRouteTicket: (...args: unknown[]) => revokeMock(...args),
  gatewayMintRouteTicket: (...args: unknown[]) => mintMock(...args),
}))

const buildSnapshotMock = jest.fn()
const enrichedMock = jest.fn()
const modelMetadataMock = jest.fn()
jest.mock("@/lib/gateway/snapshot-publisher", () => ({
  buildEnrichedGatewaySnapshot: (...args: unknown[]) => enrichedMock(...args),
  gatewayModelMetadata: (...args: unknown[]) => modelMetadataMock(...args),
  buildGatewaySnapshot: (...args: unknown[]) => buildSnapshotMock(...args),
  loadSnapshotProfileMeta: () => Promise.resolve(undefined),
}))

const settingsState = {
  settings: {
    defaultProvider: "anthropic",
    providerSettings: { anthropic: { providerId: "anthropic", apiKey: "default-key" } } as Record<
      string,
      { providerId: string; apiKey?: string }
    >,
    customProviders: [],
    modelMappings: [],
    routingConfig: { strategy: "difficulty", maxFallbackAttempts: 2 },
  },
}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: {
    getState: () => settingsState,
    subscribe: (listener: (next: typeof settingsState, prior: typeof settingsState) => void) => {
      settingsListeners.add(listener)
      return () => settingsListeners.delete(listener)
    },
  },
}))
const accountState = {
  unlockedAccountId: "local-a" as string | null,
  locked: false,
  activeAccountId: "local-a",
}
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: {
    getState: () => accountState,
    subscribe: (listener: (next: typeof accountState, prior: typeof accountState) => void) => {
      accountListeners.add(listener)
      return () => accountListeners.delete(listener)
    },
  },
}))
const activeAccountMock = jest.fn()
jest.mock("@/lib/subscription/core/transport", () => ({
  getActiveAccount: (...args: unknown[]) => activeAccountMock(...args),
}))
const modelDetailMock = jest.fn()
const subscriptionDefinitionMock = jest.fn()
jest.mock("@/lib/subscription/core/provider-registry", () => ({
  getSubscriptionProvider: (...args: unknown[]) => subscriptionDefinitionMock(...args),
}))
jest.mock("@/lib/subscription/core/model-discovery", () => ({
  getSubscriptionModel: (...args: unknown[]) => modelDetailMock(...args),
}))
const hostLeaseMock = jest.fn()
jest.mock("./host-task-lease", () => ({
  acquireHostTaskLease: (...args: unknown[]) => hostLeaseMock(...args),
}))
const credentialMock = jest.fn()
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  resolveSubscriptionProviderCredential: (...args: unknown[]) => credentialMock(...args),
}))

import {
  candidatesForModel,
  mintSessionRouteTicket,
  prepareExternalAgentGatewayRoute,
} from "./mint-session-ticket"

function snapshot(overrides: Partial<GatewayRoutingSnapshot> = {}): GatewayRoutingSnapshot {
  return {
    generatedAtMs: 1,
    aliases: [],
    providers: [
      {
        id: "anthropic",
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com",
        enabled: true,
        models: ["claude-opus-5"],
        deploymentId: "dep_anthropic",
      },
    ],
    ...overrides,
  }
}

const INPUT = {
  sessionId: "sess_1",
  executionFingerprint: "fp_1",
  model: "claude-opus-5",
  routePolicy: "gateway-preferred",
}

beforeEach(() => {
  jest.clearAllMocks()
  remoteMock.mockReturnValue(null)
  accountListeners.clear()
  settingsListeners.clear()
  flagMock.mockReturnValue(true)
  statusMock.mockResolvedValue({ running: true, boundPort: 8317 })
  configMock.mockResolvedValue({ middlewareEnabled: false })
  buildSnapshotMock.mockReturnValue(snapshot())
  enrichedMock.mockImplementation(() => ({
    ...snapshot(),
    providers: snapshot().providers.map((provider) => ({ ...provider, apiKey: "default-key" })),
  }))
  pushMock.mockResolvedValue({ accepted: true })
  revokeMock.mockResolvedValue(true)
  startMock.mockResolvedValue(undefined)
  accountState.unlockedAccountId = "local-a"
  settingsState.settings.providerSettings = {
    anthropic: { providerId: "anthropic", apiKey: "default-key" },
  }
  credentialMock.mockReset()
  subscriptionDefinitionMock.mockReset()
  modelDetailMock.mockReset()
  modelMetadataMock.mockImplementation((_settings: unknown, _provider: string, model: string) => ({
    id: model,
    maxOutputTokens: 8192,
    maxInputTokens: 100000,
  }))
  activeAccountMock.mockResolvedValue({ activeAccountId: "active-a" })
  mintMock.mockResolvedValue({ ticket: { ticketId: "tkt_1" }, secret: "sk-ticket" })
  prepareLocalTaskMock.mockReset()
  releaseLocalTaskMock.mockReset()
  releaseLocalTaskMock.mockResolvedValue(true)
  prepareLocalTaskMock.mockImplementation(
    async (req: { mint: unknown; expectedAccountGeneration?: number }) => {
      const legacy = await mintMock(req.mint, { required: true })
      return {
        ticketId: legacy.ticket.ticketId,
        secret: legacy.secret,
        boundPort: 49152,
        accountGeneration: req.expectedAccountGeneration ?? 1,
        leaseHandle: `ltl-${legacy.ticket.ticketId}`,
        claimDeadlineMs: Date.now() + 30_000,
      }
    }
  )
})

describe("candidatesForModel", () => {
  it("expands an alias into its ordered deployment candidates", () => {
    const withAlias = snapshot({
      aliases: [
        {
          alias: "fast",
          entries: [
            { providerId: "anthropic", modelId: "claude-opus-5" },
            { providerId: "openai", modelId: "gpt-5" },
          ],
        },
      ],
      providers: [
        ...snapshot().providers,
        {
          id: "openai",
          protocol: "openai",
          baseUrl: "https://api.openai.com",
          enabled: true,
          models: ["gpt-5"],
          deploymentId: "dep_openai",
        },
      ],
    })
    expect(candidatesForModel(withAlias, "fast")).toEqual([
      { deploymentId: "dep_anthropic", modelId: "claude-opus-5" },
      { deploymentId: "dep_openai", modelId: "gpt-5" },
    ])
  })

  it("puts no model the user turned off on a ticket for an alias", () => {
    const entry = { providerId: "anthropic", modelId: "claude-opus-5" }
    const alias = (available: boolean) =>
      snapshot({ aliases: [{ alias: "fast", entries: [{ ...entry, available }] }] })
    expect(candidatesForModel(alias(true), "fast")).toHaveLength(1)
    expect(candidatesForModel(alias(false), "fast")).toEqual([])
  })

  it("matches a bare model id against every enabled provider that lists it", () => {
    expect(candidatesForModel(snapshot(), "claude-opus-5")).toEqual([
      { deploymentId: "dep_anthropic", modelId: "claude-opus-5" },
    ])
  })

  it("honours a provider-pinned id", () => {
    expect(candidatesForModel(snapshot(), "anthropic:claude-opus-5")).toEqual([
      { deploymentId: "dep_anthropic", modelId: "claude-opus-5" },
    ])
    expect(candidatesForModel(snapshot(), "openai:claude-opus-5")).toEqual([])
  })

  const second = {
    id: "openai",
    protocol: "openai",
    baseUrl: "https://api.openai.com",
    enabled: true,
    models: ["claude-opus-5", "gpt-5"],
    deploymentId: "dep_openai",
  }
  const governed = (
    dataPolicy: NonNullable<GatewayRoutingSnapshot["routingPolicy"]>["dataPolicy"],
    providers: GatewayRoutingSnapshot["providers"] = [snapshot().providers[0]!, second]
  ) =>
    snapshot({
      providers,
      aliases: [
        {
          alias: "Fast",
          entries: [
            { providerId: "anthropic", modelId: "claude-opus-5" },
            { providerId: "openai", modelId: "gpt-5" },
          ],
        },
      ],
      routingPolicy: { dataPolicy } as GatewayRoutingSnapshot["routingPolicy"],
    })

  it("freezes only the provider the turn was planned on", () => {
    const both = snapshot({ providers: [snapshot().providers[0]!, second] })
    expect(candidatesForModel(both, "claude-opus-5")).toHaveLength(2)
    expect(candidatesForModel(both, "claude-opus-5", "openai")).toEqual([
      { deploymentId: "dep_openai", modelId: "claude-opus-5" },
    ])
    expect(candidatesForModel(both, "gpt-5", "anthropic")).toEqual([])
  })

  it("finds an alias in any case and leaves out its disabled providers", () => {
    const providers = [snapshot().providers[0]!, { ...second, enabled: false }]
    expect(candidatesForModel(governed(undefined, providers), "fast")).toEqual([
      { deploymentId: "dep_anthropic", modelId: "claude-opus-5" },
    ])
  })

  it.each([
    ["excluded", { locality: "any" as const, excludedProviderIds: ["openai"] }, "anthropic"],
    [
      "not on the allow list",
      { locality: "any" as const, allowedProviderIds: ["openai"] },
      "openai",
    ],
  ])("never picks a provider that is %s, unless it is named", (_name, policy, left) => {
    const snap = governed({ excludedProviderIds: [], ...policy })
    const leftOver = expect.objectContaining({ deploymentId: `dep_${left}` })
    expect(candidatesForModel(snap, "fast")).toEqual([leftOver])
    expect(candidatesForModel(snap, "claude-opus-5")).toEqual([leftOver])
    for (const id of ["anthropic", "openai"]) {
      expect(candidatesForModel(snap, `${id}:claude-opus-5`)).toHaveLength(1)
      expect(candidatesForModel(snap, "claude-opus-5", id)).toHaveLength(1)
    }
  })

  it("keeps to local providers when the policy says so", () => {
    const policy = { locality: "local-only" as const, excludedProviderIds: [] }
    const local = { ...second, locality: "local" as const }
    expect(candidatesForModel(governed(policy), "fast")).toEqual([])
    expect(candidatesForModel(governed(policy, [snapshot().providers[0]!, local]), "fast")).toEqual(
      [{ deploymentId: "dep_openai", modelId: "gpt-5" }]
    )
  })

  it("takes a listed model id with a colon over a provider id it starts with", () => {
    const relay = { ...second, id: "relay", deploymentId: "dep_relay", models: ["openai:gpt-5"] }
    const snap = snapshot({ providers: [second, relay] })
    expect(candidatesForModel(snap, "openai:gpt-5")).toEqual([
      { deploymentId: "dep_relay", modelId: "openai:gpt-5" },
    ])
  })

  it("skips disabled providers, which mint would reject as unservable", () => {
    const disabled = snapshot({
      providers: [{ ...snapshot().providers[0]!, enabled: false }],
    })
    expect(candidatesForModel(disabled, "claude-opus-5")).toEqual([])
  })

  it("falls back to the provider id when no deployment profile exists", () => {
    const legacy = snapshot({
      providers: [{ ...snapshot().providers[0]!, deploymentId: undefined }],
    })
    expect(candidatesForModel(legacy, "claude-opus-5")).toEqual([
      { deploymentId: "anthropic", modelId: "claude-opus-5" },
    ])
  })
})

describe("mintSessionRouteTicket", () => {
  it("mints against the running listener and returns the one-shot secret", async () => {
    await expect(mintSessionRouteTicket(INPUT)).resolves.toEqual({
      endpoint: "http://127.0.0.1:8317/v1",
      ticketId: "tkt_1",
      secret: "sk-ticket",
    })
    expect(mintMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess_1",
        executionFingerprint: "fp_1",
        routePolicy: "gateway-preferred",
        candidates: [{ deploymentId: "dep_anthropic", modelId: "claude-opus-5" }],
        model: "claude-opus-5",
        credentialAffinity: "session-sticky",
        allowAuthFailover: false,
      })
    )
    // Bindings are Rust's job (`default_model_bindings`); passing any here
    // would create a second implementation of the family mapping.
    expect(mintMock.mock.calls[0]![0]).not.toHaveProperty("modelBindings")
    expect(buildSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({
        routingConfig: { strategy: "difficulty", maxFallbackAttempts: 2 },
      }),
      expect.any(Number),
      undefined
    )
  })

  it("hands the publisher the whole settings, data policy included", async () => {
    await mintSessionRouteTicket(INPUT)
    expect(buildSnapshotMock.mock.calls[0]![0]).toBe(settingsState.settings)
  })

  it("mints for the planned provider alone when the caller names it", async () => {
    const providers = ["anthropic", "bedrock"].map((id) => ({
      ...snapshot().providers[0]!,
      id,
      deploymentId: `dep_${id}`,
    }))
    buildSnapshotMock.mockReturnValue(snapshot({ providers }))
    await mintSessionRouteTicket({ ...INPUT, providerId: "bedrock" })
    expect(mintMock).toHaveBeenCalledWith(
      expect.objectContaining({
        candidates: [{ deploymentId: "dep_bedrock", modelId: "claude-opus-5" }],
        credentialAffinity: "session-sticky",
        allowAuthFailover: false,
      })
    )
  })

  it("allows auth failover only when more than one candidate is frozen", async () => {
    buildSnapshotMock.mockReturnValue(
      snapshot({
        providers: [
          snapshot().providers[0]!,
          {
            id: "bedrock",
            protocol: "anthropic",
            baseUrl: "https://bedrock",
            enabled: true,
            models: ["claude-opus-5"],
            deploymentId: "dep_bedrock",
          },
        ],
      })
    )
    await mintSessionRouteTicket(INPUT)
    expect(mintMock).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialAffinity: "sticky-with-failover",
        allowAuthFailover: true,
      })
    )
  })

  it("does not mint while the capability flag is off", async () => {
    flagMock.mockReturnValue(false)
    await expect(mintSessionRouteTicket(INPUT)).resolves.toBeUndefined()
    expect(mintMock).not.toHaveBeenCalled()
  })

  it("does not mint when the listener is not running", async () => {
    statusMock.mockResolvedValue({ running: false, boundPort: null })
    await expect(mintSessionRouteTicket(INPUT)).resolves.toBeUndefined()
    expect(mintMock).not.toHaveBeenCalled()
  })

  it("does not mint when the snapshot cannot serve the model", async () => {
    await expect(
      mintSessionRouteTicket({ ...INPUT, model: "some-unrouted-model" })
    ).resolves.toBeUndefined()
    expect(mintMock).not.toHaveBeenCalled()
  })

  it("degrades to undefined rather than throwing when Rust refuses", async () => {
    mintMock.mockRejectedValue(new Error("candidate is not servable"))
    await expect(mintSessionRouteTicket(INPUT)).resolves.toBeUndefined()
  })
})

describe("required external agent gateway leases", () => {
  const input = { providerId: "anthropic", modelId: "claude-opus-5", sessionId: "task-a" } as const

  it("freezes configured bridge aliases on checked private deployments", async () => {
    configMock.mockResolvedValue({
      middlewareEnabled: false,
      bridgeModels: { search: "lookup-model" },
    })
    enrichedMock.mockResolvedValue({
      ...snapshot(),
      aliases: [
        { alias: "lookup-model", entries: [{ providerId: "anthropic", modelId: input.modelId }] },
      ],
      providers: [{ ...snapshot().providers[0], apiKey: "default-key" }],
    })
    await prepareExternalAgentGatewayRoute(input)
    const request = mintMock.mock.calls[0][0]
    expect(request.modelBindings["lookup-model"]).toBe(input.modelId)
    expect(request.selectorDeployments["lookup-model"]).toBe(
      request.selectorDeployments[input.modelId]
    )
    expect(request.providerOverrides).toHaveLength(1)
    expect(request.strictSelectors).toBe(true)
  })

  it("lets a bridge alias on the primary provider inherit the task's pinned account", async () => {
    configMock.mockResolvedValue({
      middlewareEnabled: false,
      bridgeModels: { search: "lookup-model" },
    })
    enrichedMock.mockResolvedValue({
      ...snapshot(),
      aliases: [
        { alias: "lookup-model", entries: [{ providerId: "anthropic", modelId: input.modelId }] },
      ],
      providers: [{ ...snapshot().providers[0], apiKey: "default-key" }],
    })
    credentialMock.mockImplementation(async (_provider, _settings, account) => ({
      apiKey: `key-${account}`,
      baseURL: "https://gateway.example/v1",
      protocol: "anthropic",
    }))
    await prepareExternalAgentGatewayRoute({ ...input, accountId: "pinned" })
    const request = mintMock.mock.calls[0][0]
    // Without the inherited pick the alias would fall back to the manual key
    // and land on a second deployment.
    expect(credentialMock).toHaveBeenCalledTimes(2)
    for (const call of credentialMock.mock.calls) expect(call[2]).toBe("pinned")
    expect(request.selectorDeployments["lookup-model"]).toBe(
      request.selectorDeployments[input.modelId]
    )
    expect(request.providerOverrides).toHaveLength(1)
    expect(request.providerOverrides[0].apiKey).toBe("key-pinned")
  })

  it("pins identical models to separately resolved provider accounts before mint", async () => {
    const same = input.modelId
    const other = {
      ...snapshot().providers[0],
      id: "other",
      protocol: "openai",
      apiKey: "other-manual",
      models: [same],
    }
    enrichedMock.mockResolvedValue({
      ...snapshot(),
      providers: [{ ...snapshot().providers[0], apiKey: "primary-manual" }, other],
    })
    settingsState.settings.providerSettings.other = { providerId: "other", apiKey: "other-manual" }
    credentialMock.mockImplementation(async (provider, _settings, account) => ({
      apiKey: `${provider}-${account}`,
      baseURL: `https://${provider}.example/v1`,
      protocol: provider === "anthropic" ? "anthropic" : "openai",
    }))
    const modelPlan = {
      additionalModels: ["review", "audit"],
      modelBindings: { review: same, audit: same },
      bindings: {
        review: { providerId: "other", modelId: same, accountId: "other-account" },
        audit: { providerId: "anthropic", modelId: same, accountId: "audit-account" },
      },
    }
    const result = await prepareExternalAgentGatewayRoute({ ...input, accountId: null, modelPlan })
    const request = mintMock.mock.calls[0][0]
    expect(request.providerOverrides).toHaveLength(3)
    expect(new Set(Object.values(request.selectorDeployments)).size).toBe(3)
    expect(request.modelBindings.review).toBe(same)
    expect(request.modelBindings.audit).toBe(same)
    expect(credentialMock).toHaveBeenCalledWith("other", settingsState.settings, "other-account")
    expect(credentialMock).toHaveBeenCalledWith(
      "anthropic",
      settingsState.settings,
      "audit-account"
    )
    expect(
      request.providerOverrides.find(
        (provider: { id: string }) => provider.id === request.selectorDeployments.review
      ).apiKey
    ).toBe("other-other-account")
    expect(result.modelMetadataById.review.id).toBe("review")
    expect(JSON.stringify(request.modelBindings)).not.toContain("other-account")
  })

  it("refuses an unavailable secondary account without using the primary credential", async () => {
    const source = { ...snapshot().providers[0], apiKey: "primary-manual" }
    enrichedMock.mockResolvedValue({ ...snapshot(), providers: [source] })
    credentialMock.mockResolvedValue(undefined)
    await expect(
      prepareExternalAgentGatewayRoute({
        ...input,
        accountId: null,
        modelPlan: {
          additionalModels: ["review"],
          modelBindings: { review: input.modelId },
          bindings: {
            review: {
              providerId: input.providerId,
              modelId: input.modelId,
              accountId: "denied-account",
            },
          },
        },
      })
    ).rejects.toThrow("account is unavailable")
    expect(mintMock).not.toHaveBeenCalled()
  })

  it("freezes multiple models on one deployment with exact bindings and per-model facts", async () => {
    const provider = {
      ...snapshot().providers[0],
      apiKey: "default-key",
      models: [input.modelId, "child"],
    }
    enrichedMock.mockResolvedValue({ ...snapshot(), providers: [provider] })
    modelMetadataMock.mockImplementation((_settings, _provider, id) => ({
      id,
      contextLength: id === "child" ? 32000 : 128000,
    }))
    const result = await prepareExternalAgentGatewayRoute({
      ...input,
      modelPlan: { additionalModels: ["child"], modelBindings: { haiku: "child" } },
    })
    const request = mintMock.mock.calls[0][0]
    expect(request.strictSelectors).toBe(true)
    expect(request.candidates).toHaveLength(1)
    expect(request.allowAuthFailover).toBe(false)
    expect(request.providerOverrides[0].models).toEqual([input.modelId, "child"])
    expect(request.modelBindings).toMatchObject({
      haiku: "child",
      child: "child",
      primary: input.modelId,
      [input.modelId]: input.modelId,
    })
    expect(result.modelMetadataById.child.contextLength).toBe(32000)
  })

  it.each(["missing", "no-tools"])(
    "refuses an ineligible additional model (%s) before mint",
    async (kind) => {
      if (kind === "no-tools") {
        enrichedMock.mockResolvedValue({
          ...snapshot(),
          providers: [
            { ...snapshot().providers[0], apiKey: "default-key", models: [input.modelId, "child"] },
          ],
        })
        modelMetadataMock.mockImplementation((_settings, _provider, id) => ({
          id,
          supportsTools: id !== "child",
        }))
      }
      await expect(
        prepareExternalAgentGatewayRoute({
          ...input,
          modelPlan: { additionalModels: ["child"], modelBindings: {} },
        })
      ).rejects.toThrow()
      expect(mintMock).not.toHaveBeenCalled()
    }
  )

  it("checks selected-account discovery separately for every plan model", async () => {
    subscriptionDefinitionMock.mockReturnValue({
      id: "anthropic",
      authMode: "api-key",
      modelApi: { retrieve: {} },
    })
    credentialMock.mockResolvedValue({
      apiKey: "account-key",
      baseURL: "https://api.example.test/v1",
    })
    modelDetailMock.mockImplementation(async ({ model }) => ({
      model: model === input.modelId ? { id: model, name: model } : undefined,
    }))
    await expect(
      prepareExternalAgentGatewayRoute({
        ...input,
        accountId: "selected",
        modelPlan: { additionalModels: ["child"], modelBindings: {} },
      })
    ).rejects.toThrow("does not provide")
    expect(modelDetailMock.mock.calls.map(([request]) => request.model)).toEqual([
      input.modelId,
      "child",
    ])
    expect(mintMock).not.toHaveBeenCalled()
  })

  it("keeps the frozen fingerprint and sticky deployment across revoked per-turn tickets", async () => {
    const first = await prepareExternalAgentGatewayRoute(input)
    const firstRequest = mintMock.mock.calls[0][0]
    await revokeMock(first.ticketId)
    await prepareExternalAgentGatewayRoute(input)
    const nextRequest = mintMock.mock.calls[1][0]
    expect(nextRequest.candidates).toEqual(firstRequest.candidates)
    expect(nextRequest.providerOverrides[0].deploymentId).toBe(
      firstRequest.providerOverrides[0].deploymentId
    )
    expect(nextRequest.executionFingerprint).toBe(firstRequest.executionFingerprint)
    expect(nextRequest.credentialAffinity).toBe("session-sticky")
    expect(nextRequest.allowAuthFailover).toBe(false)
  })

  it("keeps an authorized model change on the same task deployment with fresh model authority", async () => {
    enrichedMock.mockImplementation(() => ({
      ...snapshot(),
      providers: [
        {
          ...snapshot().providers[0],
          apiKey: "default-key",
          models: ["claude-opus-5", "claude-sonnet-5"],
        },
      ],
    }))
    await prepareExternalAgentGatewayRoute(input)
    await prepareExternalAgentGatewayRoute({ ...input, modelId: "claude-sonnet-5" })
    const [first, next] = mintMock.mock.calls.map(([request]) => request)
    expect(next.candidates[0].deploymentId).toBe(first.candidates[0].deploymentId)
    expect(next.candidates[0].modelId).toBe("claude-sonnet-5")
    expect(next.executionFingerprint).not.toBe(first.executionFingerprint)
  })

  it("does not share sticky deployment identity across provider accounts of the same task", async () => {
    credentialMock.mockImplementation(async (_provider, _settings, accountId) => ({
      apiKey: `key-${accountId}`,
      baseURL: "https://gateway.example/v1",
    }))
    await prepareExternalAgentGatewayRoute({ ...input, accountId: "a" })
    await prepareExternalAgentGatewayRoute({ ...input, accountId: "b" })
    const requests = mintMock.mock.calls.map(([request]) => request)
    expect(requests[0].candidates[0].deploymentId).not.toBe(requests[1].candidates[0].deploymentId)
  })

  it("does not share a deployment across tasks using the same provider account", async () => {
    await prepareExternalAgentGatewayRoute(input)
    await prepareExternalAgentGatewayRoute({ ...input, sessionId: "task-b" })
    const [first, next] = mintMock.mock.calls.map(([request]) => request)
    expect(next.candidates[0].deploymentId).not.toBe(first.candidates[0].deploymentId)
  })

  it("publishes a fresh snapshot and mints a task-only upstream even while the optional flag is off", async () => {
    flagMock.mockReturnValue(false)
    const result = await prepareExternalAgentGatewayRoute({
      ...input,
      ingressProtocol: "openai-responses",
    })
    expect(result).toMatchObject({
      endpoint: "http://127.0.0.1:49152/v1",
      ticketId: "tkt_1",
      secret: "sk-ticket",
      model: input.modelId,
      ownerAccountId: "local-a",
    })
    const [request, options] = mintMock.mock.calls[0]
    expect(options).toEqual({ required: true })
    expect(request).toMatchObject({
      routePolicy: "gateway-required",
      credentialAffinity: "session-sticky",
      allowAuthFailover: false,
      operations: ["responses", "models", "count-tokens"],
      modelBindings: { [input.modelId]: input.modelId, haiku: input.modelId },
      providerOverrides: [
        {
          apiKey: "default-key",
          models: [input.modelId],
          modelMetadata: [{ id: input.modelId, maxOutputTokens: 8192, maxInputTokens: 100000 }],
        },
      ],
    })
    expect(request.candidates[0].deploymentId).toBe(request.providerOverrides[0].id)
    expect(pushMock.mock.invocationCallOrder[0]).toBeLessThan(mintMock.mock.invocationCallOrder[0])
    expect(pushMock.mock.calls[0][0].providers[0].id).toBe("anthropic")
  })

  it("carries a task ceiling onto the desktop ticket only when one is asked for", async () => {
    await prepareExternalAgentGatewayRoute({ ...input, budget: { maxTokens: 12_000 } })
    expect(mintMock.mock.calls[0][0]).toMatchObject({ budget: { maxTokens: 12_000 } })
    await prepareExternalAgentGatewayRoute({ ...input, sessionId: "task-b" })
    expect(mintMock.mock.calls[1][0]).not.toHaveProperty("budget")
  })

  it("returns an explicit null owner for a host without local account ownership", async () => {
    accountState.unlockedAccountId = null
    statusMock.mockResolvedValue({ running: true, boundPort: 8317, accountRequired: false })
    const result = await prepareExternalAgentGatewayRoute(input)
    expect(result.ownerAccountId).toBeNull()
  })

  it.each([
    ["anthropic/claude-sonnet-4-6", "anthropic", "x-api-key"],
    ["openai/gpt-5.4", "openai", "bearer"],
  ])(
    "freezes CommandCode model-family protocol for %s before assigning a private deployment",
    async (modelId, protocol, authScheme) => {
      settingsState.settings.providerSettings = {
        commandcode: { providerId: "commandcode", apiKey: "commandcode-key" },
      }
      enrichedMock.mockResolvedValue(
        snapshot({
          providers: [
            {
              id: "commandcode",
              protocol: "openai",
              apiKey: "commandcode-key",
              baseUrl: "https://api.commandcode.ai/provider/v1",
              enabled: true,
              models: [modelId],
            },
          ],
        })
      )
      await prepareExternalAgentGatewayRoute({ ...input, providerId: "commandcode", modelId })
      const provider = mintMock.mock.calls[0][0].providerOverrides[0]
      expect(provider.id).toMatch(/^cognia-task-/)
      expect(provider).toMatchObject({ protocol, transport: { authScheme }, models: [modelId] })
      expect(pushMock.mock.calls[0][0].providers[0].protocol).toBe("openai")
    }
  )

  it("freezes an explicit account without changing the shared snapshot or global settings", async () => {
    credentialMock.mockResolvedValue({
      apiKey: "selected-key",
      baseURL: "https://selected.example/v1",
      protocol: "openai",
      apiFlavor: "responses",
      headers: { "x-region": "us" },
    })
    await prepareExternalAgentGatewayRoute({ ...input, accountId: "account-b" })
    expect(credentialMock).toHaveBeenCalledWith("anthropic", settingsState.settings, "account-b")
    expect(pushMock.mock.calls[0][0].providers[0].apiKey).toBe("default-key")
    expect(mintMock.mock.calls[0][0].providerOverrides[0]).toMatchObject({
      apiKey: "selected-key",
      apiFlavor: "responses",
      rotationEnabled: false,
      transport: { staticHeaders: [["x-region", "us"]] },
    })
  })

  it("returns the resolved account binding and keeps explicit manual bindings from following an active account", async () => {
    settingsState.settings.providerSettings = { anthropic: { providerId: "anthropic" } }
    subscriptionDefinitionMock.mockReturnValue({ id: "anthropic", authMode: "api-key" })
    credentialMock.mockResolvedValue({
      apiKey: "active-key",
      baseURL: "https://gateway.example/v1",
    })
    const route = await prepareExternalAgentGatewayRoute(input)
    expect(route.binding).toEqual({
      providerId: input.providerId,
      modelId: input.modelId,
      accountId: "active-a",
    })
    expect(credentialMock).toHaveBeenCalledWith(
      input.providerId,
      settingsState.settings,
      "active-a"
    )
    await expect(prepareExternalAgentGatewayRoute({ ...input, accountId: null })).rejects.toThrow(
      "no usable gateway credential"
    )
    expect(mintMock).toHaveBeenCalledTimes(1)
  })

  it("isolates simultaneous tasks selecting different subscription accounts", async () => {
    credentialMock.mockImplementation(async (_provider, _settings, accountId) => ({
      apiKey: `key-${accountId}`,
      baseURL: "https://gateway.example/v1",
    }))
    await Promise.all([
      prepareExternalAgentGatewayRoute({ ...input, sessionId: "task-a", accountId: "a" }),
      prepareExternalAgentGatewayRoute({ ...input, sessionId: "task-b", accountId: "b" }),
    ])
    const requests = mintMock.mock.calls.map(([request]) => request)
    expect(new Set(requests.map((request) => request.candidates[0].deploymentId)).size).toBe(2)
    expect(requests.map((request) => request.providerOverrides[0].apiKey).sort()).toEqual([
      "key-a",
      "key-b",
    ])
    expect(
      pushMock.mock.calls.every(([snapshot]) => snapshot.providers[0].apiKey === "default-key")
    ).toBe(true)
  })

  it("reads selected-account model facts transiently and rejects models unavailable to that account", async () => {
    credentialMock.mockResolvedValue({
      apiKey: "selected-key",
      baseURL: "https://selected.example/v1",
    })
    const definition = { id: input.providerId, modelApi: { list: true } }
    subscriptionDefinitionMock.mockReturnValue(definition)
    modelDetailMock.mockResolvedValue({ model: { id: input.modelId, maxOutputTokens: 4096 } })
    modelMetadataMock.mockImplementationOnce((metadataSettings, providerId, modelId) => ({
      id: modelId,
      maxOutputTokens:
        metadataSettings.providerSettings[providerId].discoveredModels[0].maxOutputTokens,
    }))
    const route = await prepareExternalAgentGatewayRoute({ ...input, accountId: "limited-account" })
    expect(route.modelMetadata).toEqual({ id: input.modelId, maxOutputTokens: 4096 })
    expect(mintMock.mock.calls[0][0].providerOverrides[0].modelMetadata).toEqual([
      route.modelMetadata,
    ])
    expect(modelDetailMock).toHaveBeenCalledWith({
      definition,
      providerAccountId: "limited-account",
      model: input.modelId,
      signal: undefined,
    })
    modelDetailMock.mockResolvedValue({ model: null })
    await expect(
      prepareExternalAgentGatewayRoute({ ...input, accountId: "limited-account" })
    ).rejects.toThrow("does not provide")
    expect(mintMock).toHaveBeenCalledTimes(1)
  })

  it("never falls back when a selected account is unavailable", async () => {
    credentialMock.mockResolvedValue(null)
    await expect(
      prepareExternalAgentGatewayRoute({ ...input, accountId: "missing" })
    ).rejects.toThrow("account is unavailable")
    expect(mintMock).not.toHaveBeenCalled()
  })

  it("refuses rejected publication and disabled or unknown models before minting", async () => {
    pushMock.mockResolvedValue({ accepted: false })
    await expect(prepareExternalAgentGatewayRoute(input)).rejects.toThrow("rejected")
    expect(mintMock).not.toHaveBeenCalled()
    pushMock.mockResolvedValue({ accepted: true })
    await expect(
      prepareExternalAgentGatewayRoute({ ...input, modelId: "missing" })
    ).rejects.toThrow("catalog")
    enrichedMock.mockResolvedValue(
      snapshot({ providers: [{ ...snapshot().providers[0], credentialFallbackAllowed: false }] })
    )
    await expect(prepareExternalAgentGatewayRoute(input)).rejects.toThrow("disabled")
  })

  it("acquires the isolated local task listener when manual gateway is stopped without calling gatewayStart, and rejects an account generation change", async () => {
    statusMock.mockResolvedValue({ running: false, boundPort: null, accountGeneration: 1 })
    const route = await prepareExternalAgentGatewayRoute(input)
    expect(startMock).not.toHaveBeenCalled()
    expect(prepareLocalTaskMock).toHaveBeenCalledTimes(1)
    expect(route.endpoint).toBe("http://127.0.0.1:49152/v1")
    await route.revoke?.()
    expect(releaseLocalTaskMock).toHaveBeenCalledWith({
      leaseHandle: "ltl-tkt_1",
      expectedAccountGeneration: 1,
    })

    prepareLocalTaskMock.mockResolvedValueOnce({
      ticketId: "tkt_stale",
      secret: "sk-ticket",
      boundPort: 49152,
      accountGeneration: 2,
      leaseHandle: "ltl-stale",
      claimDeadlineMs: Date.now() + 30_000,
    })
    statusMock.mockResolvedValueOnce({ running: false, boundPort: null, accountGeneration: 1 })
    await expect(prepareExternalAgentGatewayRoute(input)).rejects.toThrow("ownership changed")
    expect(releaseLocalTaskMock).toHaveBeenCalledWith({
      leaseHandle: "ltl-stale",
      expectedAccountGeneration: 2,
    })
  })

  it("releases a lease if cancellation or local-account switch wins the prepare race", async () => {
    const controller = new AbortController()
    prepareLocalTaskMock.mockImplementationOnce(async () => {
      controller.abort()
      return {
        ticketId: "cancelled",
        secret: "secret",
        boundPort: 49152,
        accountGeneration: 1,
        leaseHandle: "ltl-cancelled",
        claimDeadlineMs: Date.now() + 30_000,
      }
    })
    await expect(
      prepareExternalAgentGatewayRoute({ ...input, signal: controller.signal })
    ).rejects.toThrow()
    expect(releaseLocalTaskMock).toHaveBeenCalledWith({
      leaseHandle: "ltl-cancelled",
      expectedAccountGeneration: 1,
    })
    prepareLocalTaskMock.mockImplementationOnce(async () => {
      accountState.unlockedAccountId = "local-b"
      return {
        ticketId: "switched",
        secret: "secret",
        boundPort: 49152,
        accountGeneration: 1,
        leaseHandle: "ltl-switched",
        claimDeadlineMs: Date.now() + 30_000,
      }
    })
    await expect(prepareExternalAgentGatewayRoute(input)).rejects.toThrow(
      "account or model settings changed"
    )
    expect(releaseLocalTaskMock).toHaveBeenCalledWith({
      leaseHandle: "ltl-switched",
      expectedAccountGeneration: 1,
    })
  })

  it("allows a catalog-declared local OpenAI endpoint that requires no API key", async () => {
    settingsState.settings.providerSettings = { lmstudio: { providerId: "lmstudio" } }
    enrichedMock.mockResolvedValue(
      snapshot({
        providers: [
          {
            id: "lmstudio",
            protocol: "openai",
            baseUrl: "http://127.0.0.1:1234/v1",
            enabled: true,
            models: ["local-model"],
          },
        ],
      })
    )
    const route = await prepareExternalAgentGatewayRoute({
      providerId: "lmstudio",
      modelId: "local-model",
      sessionId: "local-task",
    })
    expect(route.binding.accountId).toBeNull()
    expect(mintMock.mock.calls[0][0].providerOverrides[0].apiKey).toBeUndefined()
  })

  it("keeps namespaced providers and colon-containing models unambiguous", async () => {
    const provider = {
      ...snapshot().providers[0],
      id: "plugin:sub:anthropic",
      apiKey: "k",
      models: ["family:model"],
    }
    const current = snapshot({ providers: [provider] })
    expect(candidatesForModel(current, "plugin:sub:anthropic:family:model")).toEqual([
      { deploymentId: "dep_anthropic", modelId: "family:model" },
    ])
    enrichedMock.mockResolvedValue(current)
    settingsState.settings.providerSettings[provider.id] = { providerId: provider.id, apiKey: "k" }
    await prepareExternalAgentGatewayRoute({
      ...input,
      providerId: provider.id,
      modelId: "family:model",
    })
    expect(mintMock.mock.calls[0][0].candidates[0].modelId).toBe("family:model")
  })
})

describe("remote task account authority", () => {
  it("retains desktop owner and immediately invalidates account ABA without publishing a Host snapshot", async () => {
    remoteMock.mockReturnValue({})
    const invalidated = jest.fn()
    remoteAcquireMock.mockImplementation(async (options) => {
      options.assertCurrent()
      options.subscribeAuthority(invalidated)
      return {
        endpoint: "http://127.0.0.1:9876/v1",
        ticketId: "fake-ticket",
        secret: "fake-secret",
        ownerAccountId: null,
        revoke: async () => options.onDisposed(),
      }
    })
    const route = await prepareExternalAgentGatewayRoute({
      sessionId: "remote-task",
      providerId: "anthropic",
      modelId: "claude-opus-5",
    })
    expect(route.ownerAccountId).toBe("local-a")
    expect(pushMock).not.toHaveBeenCalled()
    expect(statusMock).not.toHaveBeenCalled()
    const before = { ...accountState }
    accountListeners.forEach((listener) =>
      listener({ ...before, locked: true, unlockedAccountId: null }, before)
    )
    accountListeners.forEach((listener) =>
      listener(before, { ...before, locked: true, unlockedAccountId: null })
    )
    expect(invalidated).toHaveBeenCalledTimes(2)
    expect(remoteAcquireMock.mock.calls[0][0].assertCurrent).toThrow(
      "account or model settings changed"
    )
    await route.revoke?.()
    expect(accountListeners.size).toBe(0)
    expect(settingsListeners.size).toBe(0)
  })
  it("keeps the lease through unrelated settings writes but revokes on a route input change", async () => {
    remoteMock.mockReturnValue({})
    const invalidated = jest.fn()
    remoteAcquireMock.mockImplementation(async (options) => {
      options.subscribeAuthority(invalidated)
      return {
        endpoint: "http://127.0.0.1:9876/v1",
        ticketId: "fake-ticket",
        secret: "fake-secret",
        ownerAccountId: null,
        revoke: async () => options.onDisposed(),
      }
    })
    const original = settingsState.settings
    try {
      const route = await prepareExternalAgentGatewayRoute({
        sessionId: "remote-task",
        providerId: "anthropic",
        modelId: "claude-opus-5",
      })
      const prior = { settings: original }
      // A theme or usage-stats write replaces the settings object only.
      settingsState.settings = { ...original, theme: "dark" } as typeof original
      settingsListeners.forEach((listener) => listener({ ...settingsState }, prior))
      expect(invalidated).not.toHaveBeenCalled()
      expect(remoteAcquireMock.mock.calls[0][0].assertCurrent).not.toThrow()
      // The selected provider's credential is what the lease was built from.
      settingsState.settings = {
        ...original,
        providerSettings: { anthropic: { providerId: "anthropic", apiKey: "rotated-key" } },
      }
      settingsListeners.forEach((listener) => listener({ ...settingsState }, prior))
      expect(invalidated).toHaveBeenCalledTimes(1)
      expect(remoteAcquireMock.mock.calls[0][0].assertCurrent).toThrow(
        "account or model settings changed"
      )
      await route.revoke?.()
    } finally {
      settingsState.settings = original
    }
  })
  it("rejects account changes during credential resolution and removes subscriptions", async () => {
    remoteMock.mockReturnValue({})
    enrichedMock.mockImplementation(async () => {
      accountListeners.forEach((listener) =>
        listener({ ...accountState, locked: true }, { ...accountState, locked: false })
      )
      return snapshot()
    })
    await expect(
      prepareExternalAgentGatewayRoute({
        sessionId: "remote-task",
        providerId: "anthropic",
        modelId: "claude-opus-5",
      })
    ).rejects.toThrow("account or model settings changed")
    expect(remoteAcquireMock).not.toHaveBeenCalled()
    expect(accountListeners.size).toBe(0)
  })
})

describe("headless Host task route", () => {
  const marker = globalThis as Record<string, unknown>
  beforeEach(() => {
    marker.__COGNIA_HEADLESS__ = true
  })
  afterEach(() => {
    delete marker.__COGNIA_HEADLESS__
  })

  it("leases the server's own provider and never reads renderer settings or credentials", async () => {
    const revoke = jest.fn()
    const signal = new AbortController().signal
    const assertCurrent = jest.fn()
    hostLeaseMock.mockResolvedValueOnce({
      endpoint: "http://127.0.0.1:47823/v1",
      ticketId: "rt_host",
      secret: "sk-cognia-rt-host",
      ownerAccountId: null,
      accountGeneration: 0,
      expiresAtMs: Date.now() + 120_000,
      modelMetadata: { id: "stub-model" },
      revoke,
      signal,
      assertCurrent,
    })
    const route = await prepareExternalAgentGatewayRoute({
      providerId: "stub-openai",
      modelId: "stub-model",
      sessionId: "task-1",
      ingressProtocol: "openai-responses",
      originDeviceId: "phone-a",
    })
    expect(hostLeaseMock).toHaveBeenCalledWith({
      taskId: "task-1",
      providerId: "stub-openai",
      modelId: "stub-model",
      ingressProtocol: "openai-responses",
      originDeviceId: "phone-a",
      signal: undefined,
    })
    expect(route).toEqual({
      endpoint: "http://127.0.0.1:47823/v1",
      ticketId: "rt_host",
      secret: "sk-cognia-rt-host",
      model: "stub-model",
      modelMetadata: { id: "stub-model" },
      ownerAccountId: null,
      binding: { providerId: "stub-openai", modelId: "stub-model", accountId: null },
      revoke,
      signal,
      assertCurrent,
    })
    for (const mock of [statusMock, pushMock, mintMock, enrichedMock, credentialMock])
      expect(mock).not.toHaveBeenCalled()
  })

  it("defaults the ingress and the origin device", async () => {
    hostLeaseMock.mockResolvedValueOnce({ modelMetadata: { id: "m" } })
    await prepareExternalAgentGatewayRoute({ providerId: "p", modelId: "m", sessionId: "t" })
    expect(hostLeaseMock).toHaveBeenCalledWith(
      expect.objectContaining({ ingressProtocol: "openai-chat", originDeviceId: null })
    )
  })

  it("refuses an explicit account rather than running on a credential nobody chose", async () => {
    await expect(
      prepareExternalAgentGatewayRoute({
        providerId: "p",
        modelId: "m",
        sessionId: "t",
        accountId: "vault-account",
      })
    ).rejects.toThrow("no selectable accounts")
    expect(hostLeaseMock).not.toHaveBeenCalled()
  })

  it("refuses a model-plan binding that pins an account the Host profile cannot select", async () => {
    await expect(
      prepareExternalAgentGatewayRoute({
        providerId: "p",
        modelId: "m",
        sessionId: "t",
        modelPlan: {
          additionalModels: ["review"],
          modelBindings: { review: "m" },
          bindings: { review: { providerId: "p", modelId: "m", accountId: "vault-account" } },
        },
      })
    ).rejects.toThrow("no selectable accounts")
    expect(hostLeaseMock).not.toHaveBeenCalled()
    // An empty or manual (`null`) pick selects nothing, so the lease proceeds.
    hostLeaseMock.mockResolvedValueOnce({ modelMetadata: { id: "m" } })
    await prepareExternalAgentGatewayRoute({
      providerId: "p",
      modelId: "m",
      sessionId: "t",
      accountId: null,
      modelPlan: {
        additionalModels: ["review"],
        modelBindings: { review: "m" },
        bindings: { review: { providerId: "p", modelId: "m", accountId: null } },
      },
    })
    expect(hostLeaseMock).toHaveBeenCalledTimes(1)
  })

  it("surfaces the server's refusal instead of degrading", async () => {
    hostLeaseMock.mockRejectedValueOnce(
      new Error("the selected provider is not configured on this Host")
    )
    await expect(
      prepareExternalAgentGatewayRoute({ providerId: "p", modelId: "m", sessionId: "t" })
    ).rejects.toThrow("not configured on this Host")
  })
})
