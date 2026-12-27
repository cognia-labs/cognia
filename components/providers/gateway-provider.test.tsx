import { render, act } from "@testing-library/react"
import { GatewayProvider } from "./gateway-provider"
import { notifySubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { notifyGatewaySnapshotChanged } from "@/lib/gateway/snapshot-events"
import { bumpProviderCatalogRevision } from "@cognia/provider-core/providers/catalog-revision"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"
import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "@cognia/provider-routing/runtime-adapters"

const mockGetStatus = jest.fn()
const mockGetConfig = jest.fn()
const mockPushSnapshot = jest.fn()
const mockDecisionResponse = jest.fn()
const handlers: Record<string, (p: unknown) => void> = {}
const mockSubscribedEvents: string[] = []
const mockUnsubscribe = jest.fn()
let tauri = true
const accountState = { unlockedAccountId: "local-a" as string | null }
jest.mock("@/lib/runtime/standalone-mode", () => ({ isStandaloneChatMode: () => false }))
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: Object.assign(
    (selector: (state: typeof accountState) => unknown) => selector(accountState),
    {
      getState: () => accountState,
    }
  ),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: () => tauri,
  transport: {
    subscribe: (event: string, handler: (p: unknown) => void) => {
      mockSubscribedEvents.push(event)
      handlers[event] = (payload) =>
        handler({ ownerAccountId: "local-a", accountGeneration: 1, ...(payload as object) })
      return mockUnsubscribe
    },
  },
}))

jest.mock("@/lib/tauri/gateway", () => ({
  gatewayGetConfig: (...a: unknown[]) => mockGetConfig(...a),
  gatewayGetStatus: (...a: unknown[]) => mockGetStatus(...a),
  gatewayPushSnapshot: (...a: unknown[]) => mockPushSnapshot(...a),
  gatewayDecisionResponse: (...a: unknown[]) => mockDecisionResponse(...a),
}))

const mockForward = jest.fn()
jest.mock("@/lib/gateway/telemetry-forwarder", () => ({
  forwardGatewayOutcome: (...a: unknown[]) => mockForward(...a),
}))

const mockAppendLog = jest.fn()
jest.mock("@/lib/db/gateway-request-log", () => ({
  appendGatewayRequestLog: (...a: unknown[]) => mockAppendLog(...a),
}))

const mockResolveDecision = jest.fn(async (..._args: unknown[]) => [])
jest.mock("@/lib/gateway/decide", () => ({
  resolveGatewayDecision: (...args: unknown[]) => mockResolveDecision(...args),
}))

// Subscription enrich is a no-op pass-through in these tests (returns the
// base snapshot); the resolver itself is covered in snapshot-publisher.test.
const mockVaultCredential = jest.fn().mockResolvedValue(null)
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  resolveSubscriptionProviderCredential: (...args: unknown[]) => mockVaultCredential(...args),
}))

// The profile-meta join reads Dexie, which never settles under fake timers —
// stub the accessor layer (its own behavior is covered in
// lib/db/provider-profiles.test.ts). `undefined` meta = legacy push shape.
jest.mock("@/lib/db/provider-profiles", () => ({
  getProfileMeta: jest.fn().mockResolvedValue(undefined),
  listDeploymentProfiles: jest.fn().mockResolvedValue([]),
  listTransportProfiles: jest.fn().mockResolvedValue([]),
}))

// Wrapped so the deps `overrides` the provider assembles can be inspected. The
// publisher keeps the real dependencies.
type EngineOverrides = { getInFlight: (id: string) => number }

// Args are declared so `mock.calls[…][1]` is typed as the overrides object.
const mockBuildEngine = jest.fn((_settings: unknown, _overrides?: EngineOverrides) => ({}))
jest.mock("@cognia/provider-routing/build-preview-engine", () => ({
  ...jest.requireActual<object>("@cognia/provider-routing/build-preview-engine"),
  // Referenced lazily inside the arrow — a direct reference in the factory
  // body would hit the hoisted-mock TDZ.
  buildRoutingEngine: (settings: unknown, options?: { overrides?: EngineOverrides }) =>
    mockBuildEngine(settings, options?.overrides),
}))

/** Drive the decide round-trip and hand back the deps overrides it built. */
async function decideWith(payload: Record<string, unknown>) {
  await act(async () => {
    jest.advanceTimersByTime(1500)
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
    handlers["gateway://decide"](payload)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
  return mockBuildEngine.mock.calls.at(-1)?.[1]
}

const settingsState = {
  settings: {
    defaultProvider: "openai",
    defaultAccountIds: {} as Record<string, string>,
    providerSettings: { openai: { providerId: "openai", apiKey: "k", enabled: true } },
    customProviders: [],
    modelMappings: [
      {
        id: "fast",
        alias: "fast",
        providers: [{ providerId: "openai", modelId: "gpt-4o-mini" }],
        distribution: "priority",
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    routingConfig: { strategy: "least-busy", maxFallbackAttempts: 2 },
    autoRouting: { enabled: true, dataPolicy: { locality: "any" } } as Record<string, unknown>,
    routingFallbackEnabled: true,
    routerFusion: undefined as { enabled: boolean; surfaces: Record<string, boolean> } | undefined,
  },
}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign((selector: (s: unknown) => unknown) => selector(settingsState), {
    getState: () => settingsState,
  }),
}))

describe("GatewayProvider", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    tauri = true
    accountState.unlockedAccountId = "local-a"
    settingsState.settings.defaultAccountIds = {}
    mockVaultCredential.mockReset().mockResolvedValue(null)
    mockGetConfig.mockReset().mockResolvedValue({ subscriptionRotationProviderIds: [] })
    mockGetStatus.mockReset().mockResolvedValue({
      hasToken: true,
      ownerAccountId: "local-a",
      accountGeneration: 1,
      accountRequired: true,
    })
    mockPushSnapshot.mockReset().mockResolvedValue(undefined)
    mockForward.mockReset()
    mockUnsubscribe.mockReset()
    mockAppendLog.mockReset().mockResolvedValue(undefined)
    mockDecisionResponse.mockReset().mockResolvedValue(undefined)
    // `decideWith` reads `mock.calls.at(-1)`, so a stale call from a previous
    // test would be read as this one's.
    mockBuildEngine.mockClear()
    resetProviderRoutingRuntimeAdaptersForTesting()
    setProviderRoutingRuntimeAdapters({ getInFlight: (id) => (id === "openai" ? 2 : 0) })
    mockResolveDecision.mockClear()
    for (const k of Object.keys(handlers)) delete handlers[k]
    settingsState.settings.routingConfig.maxFallbackAttempts = 2
  })
  afterEach(() => {
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
  })

  it("pushes the snapshot (debounced) when a token exists", async () => {
    render(<GatewayProvider />)
    expect(mockPushSnapshot).not.toHaveBeenCalled() // debounced
    await act(async () => {
      jest.advanceTimersByTime(1500)
      for (let i = 0; i < 12; i += 1) await Promise.resolve()
    })
    expect(mockGetStatus).toHaveBeenCalled()
    expect(mockPushSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        providers: expect.any(Array),
        aliases: expect.any(Array),
        routingPolicy: expect.objectContaining({
          auto: expect.objectContaining({ strategy: "least-busy" }),
          maxFallbackAttempts: 2,
        }),
      }),
      { ownerAccountId: "local-a", accountGeneration: 1 }
    )
  })

  it("publishes configured upstreams before the first gateway access key exists", async () => {
    mockGetStatus.mockResolvedValue({ hasToken: false })
    render(<GatewayProvider />)
    await act(async () => {
      jest.advanceTimersByTime(1500)
      for (let i = 0; i < 30; i += 1) await Promise.resolve()
    })
    expect(mockPushSnapshot).toHaveBeenCalled()
  })

  it("reloads native gateway opt-ins and republishes after a config save", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    const before = mockPushSnapshot.mock.calls.length
    mockGetConfig.mockResolvedValue({ subscriptionRotationProviderIds: ["codex"] })
    await act(async () => {
      notifyGatewaySnapshotChanged()
      for (let i = 0; i < 40; i += 1) await Promise.resolve()
    })
    expect(mockGetConfig).toHaveBeenCalledTimes(before + 1)
    expect(mockPushSnapshot).toHaveBeenCalledTimes(before + 1)
  })

  async function flushPublication() {
    await act(async () => {
      jest.advanceTimersByTime(1500)
      for (let i = 0; i < 30; i += 1) await Promise.resolve()
    })
  }

  it.each(["opencode", "commandcode"])(
    "refreshes %s credentials after a subscription change",
    async (providerId) => {
      render(<GatewayProvider />)
      await flushPublication()
      mockPushSnapshot.mockClear()
      mockVaultCredential.mockImplementation(async (id: string) =>
        id === providerId ? { apiKey: "new-account", baseURL: "https://relay.test/v1" } : null
      )
      act(() => notifySubscriptionChanged())
      await flushPublication()
      expect(mockPushSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          providers: expect.arrayContaining([
            expect.objectContaining({ id: providerId, apiKey: "new-account" }),
          ]),
        }),
        expect.anything()
      )
    }
  )

  it("retains subscription credentials and headers when retrying a rejected snapshot", async () => {
    mockVaultCredential.mockImplementation(async (id: string) =>
      id === "opencode"
        ? { apiKey: "vault-key", baseURL: "https://relay.test/v1", headers: { "X-Tenant": "team" } }
        : null
    )
    mockPushSnapshot
      .mockResolvedValueOnce({ accepted: false })
      .mockResolvedValue({ accepted: true })
    render(<GatewayProvider />)
    await flushPublication()
    expect(mockPushSnapshot).toHaveBeenCalledTimes(2)
    expect(mockPushSnapshot.mock.calls[1][0].providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "opencode",
          apiKey: "vault-key",
          transport: { authScheme: "bearer", staticHeaders: [["x-tenant", "team"]] },
        }),
      ])
    )
  })

  it("does not publish after the local account locks during credential resolution", async () => {
    let finish!: (value: null) => void
    mockVaultCredential.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    render(<GatewayProvider />)
    await flushPublication()
    accountState.unlockedAccountId = null
    await act(async () => {
      finish(null)
      for (let i = 0; i < 30; i += 1) await Promise.resolve()
    })
    expect(mockPushSnapshot).not.toHaveBeenCalled()
  })

  it("uses the configured default subscription account when publishing", async () => {
    settingsState.settings.defaultAccountIds = { opencode: "chosen-account" }
    render(<GatewayProvider />)
    await flushPublication()
    expect(mockVaultCredential).toHaveBeenCalledWith(
      "opencode",
      expect.objectContaining({ defaultAccountIds: { opencode: "chosen-account" } }),
      undefined
    )
  })

  it("keeps publishing when an unrelated preference changes during vault lookup", async () => {
    let finish!: (value: null) => void
    mockVaultCredential.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const original = settingsState.settings
    render(<GatewayProvider />)
    await flushPublication()
    settingsState.settings = { ...original }
    await act(async () => {
      finish(null)
      for (let i = 0; i < 30; i += 1) await Promise.resolve()
    })
    expect(mockPushSnapshot).toHaveBeenCalledTimes(1)
  })

  it("rejects queued logs and outcomes from another account or older generation", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    act(() => {
      handlers["gateway://request-log"]({ ownerAccountId: "local-b", accountGeneration: 1 })
      handlers["gateway://request-outcome"]({ ownerAccountId: "local-a", accountGeneration: 0 })
      handlers["gateway://decide"]({
        ownerAccountId: "local-b",
        accountGeneration: 1,
        requestId: "old",
        model: "fast",
      })
    })
    expect(mockAppendLog).not.toHaveBeenCalled()
    expect(mockForward).not.toHaveBeenCalled()
    expect(mockDecisionResponse).not.toHaveBeenCalled()
  })

  it("refreshes on host invalidation and rejects events while locked", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    mockPushSnapshot.mockClear()
    act(() => handlers["gateway://snapshot-invalidated"]({}))
    await flushPublication()
    expect(mockPushSnapshot).toHaveBeenCalled()
    accountState.unlockedAccountId = null
    act(() => handlers["gateway://request-outcome"]({}))
    expect(mockForward).not.toHaveBeenCalled()
  })

  it("does not publish for a different host owner or without an unlocked account", async () => {
    mockGetStatus.mockResolvedValue({
      accountRequired: true,
      ownerAccountId: "local-b",
      accountGeneration: 1,
    })
    const view = render(<GatewayProvider />)
    await flushPublication()
    expect(mockPushSnapshot).not.toHaveBeenCalled()
    accountState.unlockedAccountId = null
    view.rerender(<GatewayProvider />)
    act(() => handlers["gateway://request-log"]({}))
    expect(mockAppendLog).not.toHaveBeenCalled()
  })

  it("recovers after a host status error on the next invalidation", async () => {
    mockGetStatus.mockRejectedValueOnce(new Error("host unavailable"))
    render(<GatewayProvider />)
    await flushPublication()
    expect(mockPushSnapshot).not.toHaveBeenCalled()
    act(() => handlers["gateway://snapshot-invalidated"]({}))
    await flushPublication()
    expect(mockPushSnapshot).toHaveBeenCalledTimes(1)
  })

  it("bounds repeated host rejection to one complete retry", async () => {
    mockPushSnapshot.mockResolvedValue({ accepted: false, reason: "stale generation" })
    render(<GatewayProvider />)
    await flushPublication()
    expect(mockPushSnapshot).toHaveBeenCalledTimes(2)
  })

  it("rebuilds when routing settings change during credential resolution", async () => {
    let finish!: (value: null) => void
    mockVaultCredential.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    render(<GatewayProvider />)
    await flushPublication()
    settingsState.settings = {
      ...settingsState.settings,
      routingConfig: { strategy: "least-busy", maxFallbackAttempts: 9 },
    }
    await act(async () => {
      finish(null)
      for (let i = 0; i < 60; i += 1) await Promise.resolve()
    })
    expect(mockPushSnapshot).toHaveBeenCalledTimes(1)
    expect(mockPushSnapshot.mock.calls[0][0].routingPolicy.maxFallbackAttempts).toBe(9)
  })

  it("re-publishes when routing policy settings change", async () => {
    const view = render(<GatewayProvider />)
    await act(async () => {
      jest.advanceTimersByTime(1500)
      for (let i = 0; i < 12; i += 1) await Promise.resolve()
    })
    mockPushSnapshot.mockClear()

    settingsState.settings.routingConfig.maxFallbackAttempts = 5
    view.rerender(<GatewayProvider />)
    await act(async () => {
      jest.advanceTimersByTime(1500)
      for (let i = 0; i < 12; i += 1) await Promise.resolve()
    })

    expect(mockPushSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        routingPolicy: expect.objectContaining({ maxFallbackAttempts: 5 }),
      }),
      { ownerAccountId: "local-a", accountGeneration: 1 }
    )
  })

  it.each([
    ["the data policy", { autoRouting: { enabled: true, excludedProviders: ["openai"] } }],
    ["the default model", { defaultModel: "gpt-4o" }],
    ["the fallback switch", { routingFallbackEnabled: false }],
    ["difficulty routing", { difficultyRouting: { enabled: true, threshold: 0.4 } }],
  ])("publishes again when %s changes", async (_name, change) => {
    const original = settingsState.settings
    const view = render(<GatewayProvider />)
    await flushPublication()
    mockPushSnapshot.mockClear()
    settingsState.settings = { ...original, ...change } as typeof original
    try {
      view.rerender(<GatewayProvider />)
      await flushPublication()
      expect(mockPushSnapshot).toHaveBeenCalledTimes(1)
    } finally {
      settingsState.settings = original
    }
  })

  it("publishes once for a burst of changes to the model lists", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    mockPushSnapshot.mockClear()
    for (let i = 0; i < 5; i += 1) bumpProviderCatalogRevision()
    await flushPublication()
    expect(mockPushSnapshot).toHaveBeenCalledTimes(1)
  })

  it("publishes again when a sign-in was refused, or is good again", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    mockPushSnapshot.mockClear()
    act(() => useRefusedSignInStore.getState().refuse("codex", "sign-in"))
    await flushPublication()
    expect(mockPushSnapshot).toHaveBeenCalledTimes(1)
    act(() => useRefusedSignInStore.getState().forget("codex"))
    await flushPublication()
    expect(mockPushSnapshot).toHaveBeenCalledTimes(2)
  })

  it("re-publishes at once when a Router + Fusion gateway switch changes", async () => {
    // Otherwise a lane the user just turned on would stay off at the gateway
    // until the next periodic push.
    const view = render(<GatewayProvider />)
    await act(async () => {
      jest.advanceTimersByTime(1500)
      for (let i = 0; i < 12; i += 1) await Promise.resolve()
    })
    mockPushSnapshot.mockClear()

    const original = settingsState.settings
    settingsState.settings = {
      ...original,
      routerFusion: { enabled: true, surfaces: { gatewayRuns: true } },
    }
    try {
      view.rerender(<GatewayProvider />)
      await act(async () => {
        jest.advanceTimersByTime(1500)
        for (let i = 0; i < 12; i += 1) await Promise.resolve()
      })

      expect(mockPushSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          routerFusion: { runsEnabled: true, passthroughLedgerEnabled: false },
        }),
        { ownerAccountId: "local-a", accountGeneration: 1 }
      )
    } finally {
      settingsState.settings = original
    }
  })

  it("forwards request-outcome events into telemetry", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    expect(handlers["gateway://request-outcome"]).toBeTruthy()
    act(() => {
      handlers["gateway://request-outcome"]({
        providerId: "openai",
        modelId: "gpt-4o",
        ok: true,
        latencyMs: 1,
      })
    })
    expect(mockForward).toHaveBeenCalledWith(expect.objectContaining({ providerId: "openai" }))
  })

  it("shares one telemetry sink across two mounted desktop providers", async () => {
    mockSubscribedEvents.length = 0
    const view = render(
      <>
        <GatewayProvider />
        <GatewayProvider />
      </>
    )
    await flushPublication()
    expect(
      mockSubscribedEvents.filter((event) => event === "gateway://request-outcome")
    ).toHaveLength(1)
    expect(mockSubscribedEvents.filter((event) => event === "gateway://request-log")).toHaveLength(
      1
    )
    act(() =>
      handlers["gateway://request-outcome"]({
        providerId: "openai",
        modelId: "gpt-4o",
        ok: true,
        latencyMs: 1,
      })
    )
    expect(mockForward).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("persists request-log events into Dexie", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    expect(handlers["gateway://request-log"]).toBeTruthy()
    const row = {
      id: "log-1",
      at: "2026-07-03T00:00:00Z",
      route: "/v1/chat/completions",
      remoteIp: "127.0.0.1",
      keyId: "k1",
      model: "fast",
      providerId: "groq",
      status: 200,
      latencyMs: 12,
      inputTokens: 3,
      outputTokens: 5,
      error: null,
      stream: false,
    }
    act(() => {
      handlers["gateway://request-log"](row)
    })
    expect(mockAppendLog).toHaveBeenCalledWith(
      expect.objectContaining({ id: "log-1", status: 200 })
    )
  })

  it("answers a gateway://decide request via gatewayDecisionResponse", async () => {
    render(<GatewayProvider />)
    await flushPublication()
    expect(handlers["gateway://decide"]).toBeTruthy()
    await act(async () => {
      handlers["gateway://decide"]({ requestId: "r1", model: "no-such-alias" })
      for (let i = 0; i < 12; i += 1) await Promise.resolve()
      await Promise.resolve()
    })
    // No alias matches → empty entries (gateway falls back to its snapshot),
    // but the round-trip is always answered so the Rust side doesn't wait out
    // the full timeout.
    expect(mockDecisionResponse).toHaveBeenCalledWith("r1", [])
  })

  it("folds the gateway's own in-flight counts into the least-busy signal", async () => {
    // The renderer's in-flight store is written only by the chat plane, so
    // without this merge a burst of concurrent gateway requests all score every
    // provider as idle and pile onto one deployment.
    render(<GatewayProvider />)
    const overrides = await decideWith({
      requestId: "r2",
      model: "some-alias",
      inFlight: { openai: 3 },
    })
    expect(overrides?.getInFlight("openai")).toBe(5) // 2 chat-plane + 3 gateway
    expect(overrides?.getInFlight("anthropic")).toBe(0)
  })

  it("falls back to the chat-plane count when the gateway sends no in-flight map", async () => {
    render(<GatewayProvider />)
    const overrides = await decideWith({ requestId: "r3", model: "some-alias" })
    expect(overrides?.getInFlight("openai")).toBe(2)
  })

  it("decides under the settings that are live when the request comes", async () => {
    render(<GatewayProvider />)
    await decideWith({ requestId: "r-policy", model: "some-alias" })
    expect(mockResolveDecision).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "r-policy" }),
      expect.any(Object),
      settingsState.settings
    )
  })

  it("is inert outside Tauri", () => {
    tauri = false
    render(<GatewayProvider />)
    act(() => {
      jest.advanceTimersByTime(5000)
    })
    expect(mockPushSnapshot).not.toHaveBeenCalled()
    expect(mockUnsubscribe).not.toHaveBeenCalled()
  })

  it("detaches the telemetry subscription on unmount", () => {
    const { unmount } = render(<GatewayProvider />)
    unmount()
    expect(mockUnsubscribe).toHaveBeenCalled()
  })
})
