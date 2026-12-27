import {
  buildEnrichedGatewaySnapshot,
  buildGatewaySnapshot,
  enrichSnapshotWithSubscriptionCreds,
  enrichSnapshotWithSubscriptionPools,
  gatewayModelMetadata,
  loadSnapshotProfileMeta,
  type SnapshotProfileMeta,
  type SnapshotSettingsSlice,
} from "./snapshot-publisher"
import type { GatewayRoutingSnapshot } from "@/types/gateway"
import {
  DEFAULT_ROUTING_CONFIG,
  type ModelMapping,
  type RoutingConfig,
} from "@cognia/provider-types/model-mapping"
import {
  EMPTY_PROVIDER_HEALTH_METRICS,
  type ProviderHealthMetrics,
} from "@cognia/provider-types/health-metrics"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"
import type { AccountSummary } from "@cognia/plugin-contract/types/subscription/index"
import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "@cognia/provider-routing/runtime-adapters"
import type { AppSettings } from "@cognia/agent-config-types"
import * as profiles from "@/lib/db/provider-profiles"
import {
  registerPluginSubscriptionProvider,
  unregisterSubscriptionProvidersByPlugin,
} from "@/lib/subscription/core/provider-registry"

let mockAccounts: Record<string, boolean> = {}
jest.mock("@/lib/ai/provider-availability", () => {
  const actual = jest.requireActual("@/lib/ai/provider-availability")
  return {
    ...actual,
    getProviderSignIns: () => ({ ...actual.getProviderSignIns(), accounts: mockAccounts }),
  }
})
jest.mock("@/lib/db/provider-profiles", () => ({
  getProfileMeta: jest.fn(),
  listDeploymentProfiles: jest.fn(),
  listTransportProfiles: jest.fn(),
}))

describe("subscription account snapshot projection", () => {
  const summary = (id: string, fields: Partial<AccountSummary> = {}): AccountSummary => ({
    id,
    provider: "codex",
    variant: "codex",
    expiresAtMs: 0,
    createdAtMs: 1,
    lastUsedAtMs: 2,
    authMode: "chatgpt",
    credentialSource: "managed",
    health: "ready",
    isExternal: false,
    ...fields,
  })
  const snapshot = (): GatewayRoutingSnapshot => ({
    providers: [
      {
        id: "codex",
        protocol: "openai",
        apiFlavor: "responses",
        apiKey: "active",
        baseUrl: "https://active.invalid/v1",
        enabled: true,
        models: ["claude-sonnet-5", "gpt-5"],
      },
    ],
    aliases: [],
    generatedAtMs: 10_000,
  })

  it("lists safe opt-in candidates without reading sibling credentials or quota", async () => {
    const resolveCredential = jest.fn()
    const readLimits = jest.fn()
    const result = await enrichSnapshotWithSubscriptionPools(
      snapshot(),
      [{ providerId: "codex", vaultProviderId: "codex", rotationEnabled: false }],
      {
        listAccounts: async () => [
          summary("one"),
          summary("two"),
          summary("blocked", { health: "reauth_required" }),
        ],
        resolveCredential,
        readLimits,
      },
      10_000
    )
    expect(result.subscriptionRotationProviders).toEqual([{ providerId: "codex", accountCount: 2 }])
    expect(result.providers[0].subscriptionPool).toBeUndefined()
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(readLimits).not.toHaveBeenCalled()
  })

  it("retains each opted-in account endpoint, headers and cached allowance scope", async () => {
    const resolveCredential = jest.fn(async (_provider: string, id: string) => ({
      apiKey: `key-${id}`,
      baseURL: `https://${id}.invalid/v1`,
      headers: { "ChatGPT-Account-Id": id },
      apiFlavor: "responses" as const,
    }))
    const result = await enrichSnapshotWithSubscriptionPools(
      snapshot(),
      [
        {
          providerId: "codex",
          vaultProviderId: "codex",
          rotationEnabled: true,
          baseUrl: "https://two.invalid/v1",
          transport: { authScheme: "bearer", staticHeaders: [["x-tenant", "tenant"]] },
        },
      ],
      {
        listAccounts: async () => [
          summary("one"),
          summary("two"),
          summary("expired", { expiresAtMs: 9999 }),
        ],
        resolveCredential,
        readLimits: async (_provider, id) => ({
          provider: "codex",
          accountId: id,
          fetchedAt: 9500,
          meters: [
            {
              id: "session",
              kind: "window",
              usedPct: id === "one" ? 100 : 20,
              resetAt: 20_000,
              status: "ok",
            },
            {
              id: "weekly_sonnet",
              kind: "window",
              usedPct: 100,
              resetAt: 30_000,
              status: "exceeded",
            },
            { id: "unscoped_custom", kind: "window", usedPct: 100, status: "exceeded" },
          ],
        }),
      },
      10_000
    )
    const pool = result.providers[0].subscriptionPool!
    expect(result.providers[0].apiKey).toBe("active")
    expect(result.providers[0].baseUrl).toBe("https://active.invalid/v1")
    expect(pool.quotaFreshnessMs).toBe(300_000)
    expect(pool.accounts).toHaveLength(2)
    expect(pool.accounts[1]).toMatchObject({
      accountId: "two",
      apiKey: "key-two",
      baseUrl: "https://two.invalid/v1",
      transport: {
        staticHeaders: [
          ["x-tenant", "tenant"],
          ["chatgpt-account-id", "two"],
        ],
      },
      quotaObservedAtMs: 9500,
    })
    // The provider's headers belong to its own address, which only "two" shares.
    expect(pool.accounts[0]).toMatchObject({
      apiKey: "key-one",
      baseUrl: "https://one.invalid/v1",
      transport: { staticHeaders: [["chatgpt-account-id", "one"]] },
    })
    expect(pool.accounts[0].windows).toEqual([
      { id: "session", usedPct: 100, resetAtMs: 20_000 },
      { id: "weekly_sonnet", usedPct: 100, resetAtMs: 30_000, modelIds: ["claude-sonnet-5"] },
    ])
    expect(resolveCredential.mock.calls.map((call) => call[1])).toEqual(["one", "two"])
  })

  it("never broadens an explicit account or overrides a configured manual credential", async () => {
    const resolveCredential = jest.fn()
    const readLimits = jest.fn()
    for (const source of [
      {
        providerId: "codex",
        vaultProviderId: "codex",
        rotationEnabled: true,
        selectedAccountId: "chosen",
      },
      {
        providerId: "codex",
        vaultProviderId: "codex",
        rotationEnabled: true,
        manualCredential: true,
      },
    ]) {
      const result = await enrichSnapshotWithSubscriptionPools(
        snapshot(),
        [source],
        {
          listAccounts: async () => [summary("one"), summary("two")],
          resolveCredential,
          readLimits,
        },
        10_000
      )
      expect(result.providers[0].apiKey).toBe("active")
      expect(result.providers[0].subscriptionPool).toBeUndefined()
      if ("selectedAccountId" in source)
        expect(result.providers[0].selectedSubscriptionAccountId).toBe("chosen")
    }
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(readLimits).not.toHaveBeenCalled()
  })

  it("keeps unavailable quota unknown and uses Google API-key authentication with headers", async () => {
    const result = await enrichSnapshotWithSubscriptionCreds(
      { providers: [], aliases: [], generatedAtMs: 1 },
      ["google-sub"],
      async () => ({
        apiKey: "google-key",
        baseURL: "https://google.invalid/v1beta",
        protocol: "google",
        headers: { "x-tenant": "one" },
      })
    )
    expect(result.providers[0].transport).toEqual({
      authScheme: "custom-header",
      authHeaderName: "x-goog-api-key",
      staticHeaders: [["x-tenant", "one"]],
    })
    const pools = await enrichSnapshotWithSubscriptionPools(
      result,
      [{ providerId: "google-sub", vaultProviderId: "google-sub", rotationEnabled: true }],
      {
        listAccounts: async () => [summary("one")],
        resolveCredential: async () => ({
          apiKey: "one",
          baseURL: "https://google.invalid/v1beta",
          protocol: "google",
        }),
        readLimits: async () => null,
      },
      10_000
    )
    expect(pools.providers[0].subscriptionPool!.accounts[0].windows).toEqual([])
    expect(pools.providers[0].subscriptionPool!.accounts[0].quotaObservedAtMs).toBeUndefined()
  })
})

const mapping = (
  alias: string,
  providers: ModelMapping["providers"],
  enabled = true
): ModelMapping => ({
  id: `m-${alias}`,
  alias,
  providers,
  distribution: "priority",
  enabled,
  createdAt: 1,
  updatedAt: 1,
})

describe("buildGatewaySnapshot", () => {
  it("stamps the injected timestamp", () => {
    expect(buildGatewaySnapshot({}, 999).generatedAtMs).toBe(999)
  })

  describe("Router + Fusion switches", () => {
    it("[ACC:OFF-01] tells the gateway both lanes are off unless literally switched on", () => {
      expect(buildGatewaySnapshot({}, 1).routerFusion).toEqual({
        runsEnabled: false,
        passthroughLedgerEnabled: false,
      })
      // A surface switch without the master is still off, and so is a truthy
      // value that is not the boolean.
      const surfaceOnly = {
        routerFusion: { enabled: false, surfaces: { gatewayRuns: true } },
      } as unknown as SnapshotSettingsSlice
      expect(buildGatewaySnapshot(surfaceOnly, 1).routerFusion?.runsEnabled).toBe(false)
      const truthy = {
        routerFusion: { enabled: true, surfaces: { gatewayPassthroughLedger: 1 } },
      } as unknown as SnapshotSettingsSlice
      expect(buildGatewaySnapshot(truthy, 1).routerFusion?.passthroughLedgerEnabled).toBe(false)
    })

    it("carries each gateway lane's own switch", () => {
      const runsOnly = {
        routerFusion: { enabled: true, surfaces: { gatewayRuns: true } },
      } as unknown as SnapshotSettingsSlice
      expect(buildGatewaySnapshot(runsOnly, 1).routerFusion).toEqual({
        runsEnabled: true,
        passthroughLedgerEnabled: false,
      })
      const both = {
        routerFusion: {
          enabled: true,
          surfaces: { gatewayRuns: true, gatewayPassthroughLedger: true },
        },
      } as unknown as SnapshotSettingsSlice
      expect(buildGatewaySnapshot(both, 1).routerFusion).toEqual({
        runsEnabled: true,
        passthroughLedgerEnabled: true,
      })
    })

    it("reports the switch, not the breaker: a tripped lane is still on for the gateway", () => {
      // The brain answers a tripped lane itself (503 / bypassed:breaker_tripped);
      // pushing "off" here would turn that into a misleading 403 / surface_off.
      const tripped = {
        routerFusion: {
          enabled: true,
          surfaces: { gatewayRuns: true },
          trippedSurfaces: { gatewayRuns: { trippedAt: 1 } },
        },
      } as unknown as SnapshotSettingsSlice
      expect(buildGatewaySnapshot(tripped, 1).routerFusion?.runsEnabled).toBe(true)
    })
  })

  it("omits version/authority for legacy pushes (no profile meta)", () => {
    const snap = buildGatewaySnapshot({}, 1)
    expect(snap.profileVersion).toBeUndefined()
    expect(snap.authority).toBeUndefined()
  })

  it("stamps profileVersion + renderer authority and joins deployment/transport (ADR-0090)", () => {
    const slice: SnapshotSettingsSlice = {
      providerSettings: {
        openai: { providerId: "openai", apiKey: "sk-o", enabled: true },
      } as unknown as SnapshotSettingsSlice["providerSettings"],
    }
    const snap = buildGatewaySnapshot(slice, 1, {
      profileVersion: 7,
      byLegacyId: {
        openai: {
          deploymentId: "openai",
          transport: {
            authScheme: "bearer",
            staticHeaders: [["x-tenant", "t1"]],
          },
        },
      },
    })
    expect(snap.profileVersion).toBe(7)
    expect(snap.authority).toBe("renderer")
    const openai = snap.providers.find((p) => p.id === "openai")
    expect(openai?.deploymentId).toBe("openai")
    expect(openai?.transport).toEqual({
      authScheme: "bearer",
      staticHeaders: [["x-tenant", "t1"]],
    })
    // Providers without a derived row stay untouched.
    expect(snap.providers.filter((p) => p.id !== "openai").every((p) => !p.deploymentId)).toBe(true)
  })

  // The projection contributes headers; the credential header follows the
  // protocol the resolver chose, so a stale/derived scheme can't turn a
  // Google key into a Bearer token.
  it("keeps the resolver protocol's auth when a derived transport is joined", () => {
    const slice: SnapshotSettingsSlice = {
      providerSettings: {
        google: { providerId: "google", apiKey: "g-key", enabled: true },
        openai: { providerId: "openai", apiKey: "sk-o", enabled: true },
      } as unknown as SnapshotSettingsSlice["providerSettings"],
    }
    const snap = buildGatewaySnapshot(slice, 1, {
      profileVersion: 2,
      byLegacyId: {
        google: {
          deploymentId: "google",
          transport: { authScheme: "bearer", staticHeaders: [["x-tenant", "t1"]] },
        },
        openai: {
          deploymentId: "openai",
          transport: { authScheme: "custom-header", authHeaderName: "x-goog-api-key" },
        },
      },
    })
    expect(snap.providers.find((p) => p.id === "google")?.transport).toEqual({
      authScheme: "custom-header",
      authHeaderName: "x-goog-api-key",
      staticHeaders: [["x-tenant", "t1"]],
    })
    expect(snap.providers.find((p) => p.id === "openai")?.transport).toEqual({
      authScheme: "bearer",
    })
  })

  it("resolves enabled built-in providers with protocol + key + baseURL", () => {
    const slice: SnapshotSettingsSlice = {
      providerSettings: {
        openai: { providerId: "openai", apiKey: "sk-o", enabled: true },
      } as unknown as SnapshotSettingsSlice["providerSettings"],
    }
    const snap = buildGatewaySnapshot(slice, 1)
    const openai = snap.providers.find((p) => p.id === "openai")
    expect(openai).toMatchObject({ protocol: "openai", apiKey: "sk-o", enabled: true })
  })

  it("publishes an alias stored without a switch, which is on in the app too", () => {
    const { enabled: _enabled, ...unswitched } = mapping("fast", [
      { providerId: "ghost", modelId: "m" },
    ])
    const slice = { modelMappings: [unswitched] } as unknown as SnapshotSettingsSlice
    const snap = buildGatewaySnapshot(slice, 1)
    expect(snap.aliases.map(({ alias }) => alias)).toEqual(["fast"])
    expect(snap.providers.map(({ id }) => id)).toContain("ghost")
  })

  it("emits an unresolved provider as enabled:false (UI can still see it)", () => {
    const slice: SnapshotSettingsSlice = {
      // referenced by an alias but never configured → no key/baseURL
      modelMappings: [mapping("fast", [{ providerId: "ghost", modelId: "m" }])],
    }
    const snap = buildGatewaySnapshot(slice, 1)
    const ghost = snap.providers.find((p) => p.id === "ghost")
    expect(ghost).toMatchObject({ id: "ghost", enabled: false })
  })

  it("carries custom-provider protocol + models", () => {
    const slice: SnapshotSettingsSlice = {
      customProviders: [
        {
          id: "acme",
          isCustom: true,
          apiProtocol: "openai",
          baseURL: "https://acme.dev/v1",
          apiKey: "sk-a",
          customModels: ["acme-1", "acme-2"],
        },
      ] as unknown as SnapshotSettingsSlice["customProviders"],
    }
    const snap = buildGatewaySnapshot(slice, 1)
    const acme = snap.providers.find((p) => p.id === "acme")
    expect(acme).toMatchObject({
      protocol: "openai",
      baseUrl: "https://acme.dev/v1",
      apiKey: "sk-a",
      enabled: true,
    })
    expect(acme?.models).toEqual(["acme-1", "acme-2"])
  })

  it("carries a model the user added to a built-in provider by its id", () => {
    const slice = {
      providerSettings: {
        openai: {
          providerId: "openai",
          enabled: true,
          apiKey: "sk-o",
          defaultModel: "",
          customModels: ["my-deployment"],
        },
      },
    } as unknown as SnapshotSettingsSlice
    const models = buildGatewaySnapshot(slice, 1).providers.find((p) => p.id === "openai")?.models
    expect(models).toContain("my-deployment")
    expect(models!.length).toBeGreaterThan(5)
  })

  it("publishes only enabled aliases, preserving entry order", () => {
    const slice: SnapshotSettingsSlice = {
      modelMappings: [
        mapping("fast", [
          { providerId: "groq", modelId: "llama" },
          { providerId: "openai", modelId: "gpt-4o-mini" },
        ]),
        mapping("off", [{ providerId: "x", modelId: "y" }], false),
        mapping("empty", []),
      ],
    }
    const snap = buildGatewaySnapshot(slice, 1)
    expect(snap.aliases.map((a) => a.alias)).toEqual(["fast"])
    expect(snap.aliases[0].entries.map((e) => e.providerId)).toEqual(["groq", "openai"])
  })

  it("publishes V2 alias distribution and the local auto-routing policy", () => {
    const weighted = mapping("balanced", [
      { providerId: "groq", modelId: "llama", weight: 3 },
      { providerId: "openai", modelId: "gpt-4o-mini", weight: 1 },
    ])
    weighted.distribution = "weighted"
    const snap = buildGatewaySnapshot(
      {
        modelMappings: [weighted],
        routingConfig: {
          ...DEFAULT_ROUTING_CONFIG,
          strategy: "least-busy",
          maxFallbackAttempts: 4,
        },
      },
      42
    )

    expect(snap.routingPolicy).toMatchObject({
      schemaVersion: 2,
      policyRevision: "42",
      auto: { modelId: "auto", strategy: "least-busy" },
      maxFallbackAttempts: 4,
    })
    expect(snap.aliases[0]).toMatchObject({
      distribution: "weighted",
      entries: [
        { providerId: "groq", modelId: "llama", weight: 3 },
        { providerId: "openai", modelId: "gpt-4o-mini", weight: 1 },
      ],
    })
  })

  it("dedupes provider ids referenced by aliases and settings", () => {
    const slice: SnapshotSettingsSlice = {
      providerSettings: {
        openai: { providerId: "openai", apiKey: "k", enabled: true },
      } as unknown as SnapshotSettingsSlice["providerSettings"],
      modelMappings: [mapping("a", [{ providerId: "openai", modelId: "gpt-4o" }])],
    }
    const snap = buildGatewaySnapshot(slice, 1)
    expect(snap.providers.filter((p) => p.id === "openai")).toHaveLength(1)
  })

  it("carries the upstream key pool + strategy when rotation is enabled", () => {
    const slice: SnapshotSettingsSlice = {
      providerSettings: {
        openai: {
          providerId: "openai",
          apiKey: "sk-primary",
          enabled: true,
          apiKeys: ["sk-a", " sk-b ", "", "sk-a"], // blanks + dupes are cleaned
          apiKeyRotationEnabled: true,
          apiKeyRotationStrategy: "least-used",
        },
      } as unknown as SnapshotSettingsSlice["providerSettings"],
    }
    const openai = buildGatewaySnapshot(slice, 1).providers.find((p) => p.id === "openai")
    expect(openai).toMatchObject({
      apiKey: "sk-primary",
      apiKeys: ["sk-a", "sk-b"],
      rotationEnabled: true,
      rotationStrategy: "least-used",
    })
  })

  it("omits the pool when rotation is disabled", () => {
    const slice: SnapshotSettingsSlice = {
      providerSettings: {
        openai: {
          providerId: "openai",
          apiKey: "sk-primary",
          enabled: true,
          apiKeys: ["sk-a", "sk-b"],
          apiKeyRotationEnabled: false,
        },
      } as unknown as SnapshotSettingsSlice["providerSettings"],
    }
    const openai = buildGatewaySnapshot(slice, 1).providers.find((p) => p.id === "openai")
    expect(openai?.apiKeys).toBeUndefined()
    expect(openai?.rotationEnabled).toBeUndefined()
  })

  it("resolves a provider configured with only a rotation pool (blank primary key)", () => {
    const slice: SnapshotSettingsSlice = {
      providerSettings: {
        openai: {
          providerId: "openai",
          apiKey: "",
          enabled: true,
          apiKeys: ["sk-pool-1", "sk-pool-2"],
          apiKeyRotationEnabled: true,
        },
      } as unknown as SnapshotSettingsSlice["providerSettings"],
    }
    const openai = buildGatewaySnapshot(slice, 1).providers.find((p) => p.id === "openai")
    // pool[0] stands in as the resolver's single key → provider becomes usable.
    expect(openai).toMatchObject({ enabled: true, apiKey: "sk-pool-1" })
    expect(openai?.apiKeys).toEqual(["sk-pool-1", "sk-pool-2"])
  })
})

describe("loadSnapshotProfileMeta", () => {
  it("keeps the legacy path when no account profile has been derived", async () => {
    jest.mocked(profiles.getProfileMeta).mockResolvedValue(undefined)
    await expect(loadSnapshotProfileMeta()).resolves.toBeUndefined()
  })

  it("projects the deployment switch and transport headers without credentials", async () => {
    jest
      .mocked(profiles.getProfileMeta)
      .mockResolvedValue({ profileVersion: 7 } as Awaited<
        ReturnType<typeof profiles.getProfileMeta>
      >)
    jest.mocked(profiles.listDeploymentProfiles).mockResolvedValue([
      {
        id: "deployment",
        legacyProviderId: "opencode",
        enabled: false,
        transportProfileRef: "relay",
        models: [],
      },
      { id: "unmapped", enabled: true, transportProfileRef: "missing", models: [] },
      { id: "simple", enabled: true, transportProfileRef: "bearer", models: [] },
    ] as unknown as Awaited<ReturnType<typeof profiles.listDeploymentProfiles>>)
    jest.mocked(profiles.listTransportProfiles).mockResolvedValue([
      {
        id: "relay",
        auth: { scheme: "custom-header", name: "x-token" },
        staticHeaders: { "x-tenant": "team" },
        forwardedSemanticHeaders: ["x-request-id"],
      },
      { id: "bearer", auth: { scheme: "bearer" } },
    ] as Awaited<ReturnType<typeof profiles.listTransportProfiles>>)
    const meta = await loadSnapshotProfileMeta()
    expect(meta).toMatchObject({
      profileVersion: 7,
      byLegacyId: {
        opencode: {
          deploymentId: "deployment",
          enabled: false,
          transport: {
            authScheme: "custom-header",
            authHeaderName: "x-token",
            staticHeaders: [["x-tenant", "team"]],
            forwardedSemanticHeaders: ["x-request-id"],
          },
        },
        unmapped: { deploymentId: "unmapped" },
        simple: { transport: { authScheme: "bearer" } },
      },
    })
    expect(meta?.byLegacyId.unmapped.transport).toBeUndefined()
  })
})

describe("enrichSnapshotWithSubscriptionCreds", () => {
  const snap = (providers: GatewayRoutingSnapshot["providers"]): GatewayRoutingSnapshot => ({
    providers,
    aliases: [],
    generatedAtMs: 1,
  })

  it("leaves the row's headers behind when an account is served from another address", async () => {
    const result = await enrichSnapshotWithSubscriptionCreds(
      snap([
        {
          id: "commandcode",
          protocol: "openai",
          baseUrl: "https://gateway.corp.test/v1",
          enabled: false,
          models: [],
          transport: {
            authScheme: "bearer",
            staticHeaders: [["x-gateway-token", "FAKE-CORP-TOKEN"]],
          },
        },
      ]),
      ["commandcode"],
      async () => ({ apiKey: "FAKE-ACCOUNT", baseURL: "https://api.commandcode.ai/provider/v1" })
    )
    expect(result.providers[0]).toMatchObject({
      apiKey: "FAKE-ACCOUNT",
      baseUrl: "https://api.commandcode.ai/provider/v1",
      transport: { authScheme: "bearer" },
    })
    expect(JSON.stringify(result)).not.toContain("FAKE-CORP-TOKEN")
  })

  it("preserves an explicit provider disable when a vault credential exists", async () => {
    const base = buildGatewaySnapshot(
      {
        providerSettings: {
          opencode: { providerId: "opencode", enabled: false, apiKey: "" },
        } as unknown as SnapshotSettingsSlice["providerSettings"],
      },
      1
    )
    const resolve = jest
      .fn()
      .mockResolvedValue({ apiKey: "vault-key", baseURL: "https://relay.test/v1" })
    const result = await enrichSnapshotWithSubscriptionCreds(base, ["opencode"], resolve)
    expect(result.providers.find((p) => p.id === "opencode")?.enabled).toBe(false)
    // Anthropic is on without a settings row and is still asked for.
    expect(resolve).not.toHaveBeenCalledWith("opencode")
  })

  it("preserves a disabled deployment profile when enriching credentials", async () => {
    const base = buildGatewaySnapshot(
      {
        providerSettings: {
          opencode: { providerId: "opencode", enabled: true, apiKey: "" },
        } as unknown as SnapshotSettingsSlice["providerSettings"],
      },
      1,
      {
        profileVersion: 1,
        byLegacyId: { opencode: { deploymentId: "d", enabled: false } },
      }
    )
    const result = await enrichSnapshotWithSubscriptionCreds(base, ["opencode"], async () => ({
      apiKey: "vault-key",
      baseURL: "https://relay.test/v1",
    }))
    expect(result.providers.find((p) => p.id === "opencode")?.enabled).toBe(false)
  })

  it("merges relay headers case-insensitively while preserving transport behavior", async () => {
    const result = await enrichSnapshotWithSubscriptionCreds(
      snap([
        {
          id: "opencode",
          protocol: "openai",
          baseUrl: "https://relay.test/v1",
          enabled: false,
          models: [],
          transport: {
            authScheme: "bearer",
            staticHeaders: [
              ["x-tenant", "old"],
              ["x-client", "desktop"],
            ],
            forwardedSemanticHeaders: ["x-request-id"],
          },
        },
      ]),
      ["opencode"],
      async () => ({
        apiKey: "vault-key",
        baseURL: "https://relay.test/v1",
        headers: { "X-Tenant": "new", "x-cognia-private": "omit" },
      })
    )
    expect(result.providers[0].transport).toEqual({
      authScheme: "bearer",
      staticHeaders: [
        ["x-tenant", "new"],
        ["x-client", "desktop"],
      ],
      forwardedSemanticHeaders: ["x-request-id"],
    })
  })

  it("fills a keyless provider from the vault", async () => {
    const out = await enrichSnapshotWithSubscriptionCreds(
      snap([{ id: "opencode", protocol: "openai", baseUrl: "", enabled: false, models: [] }]),
      ["opencode"],
      async (id) => (id === "opencode" ? { apiKey: "sk-zen", baseURL: "https://zen/v1" } : null)
    )
    expect(out.providers[0]).toMatchObject({
      id: "opencode",
      apiKey: "sk-zen",
      baseUrl: "https://zen/v1",
      enabled: true,
    })
  })

  it("appends a probed provider absent from the base snapshot", async () => {
    const out = await enrichSnapshotWithSubscriptionCreds(snap([]), ["opencode-go"], async () => ({
      apiKey: "sk-go",
      baseURL: "https://go/v1",
    }))
    expect(out.providers).toHaveLength(1)
    expect(out.providers[0]).toMatchObject({
      id: "opencode-go",
      protocol: "openai",
      apiKey: "sk-go",
    })
  })

  it("never clobbers an explicitly configured key", async () => {
    const out = await enrichSnapshotWithSubscriptionCreds(
      snap([
        {
          id: "openai",
          protocol: "openai",
          baseUrl: "u",
          apiKey: "sk-real",
          enabled: true,
          models: [],
        },
      ]),
      [],
      async () => ({ apiKey: "sk-vault", baseURL: "v" })
    )
    expect(out.providers[0].apiKey).toBe("sk-real")
  })

  it("leaves the snapshot unchanged when the resolver returns null", async () => {
    const base = snap([
      { id: "groq", protocol: "openai", baseUrl: "u", apiKey: "k", enabled: true, models: [] },
    ])
    const out = await enrichSnapshotWithSubscriptionCreds(base, ["opencode"], async () => null)
    expect(out.providers).toEqual(base.providers)
  })

  it("tolerates a throwing resolver", async () => {
    const out = await enrichSnapshotWithSubscriptionCreds(
      snap([{ id: "opencode", protocol: "openai", baseUrl: "", enabled: false, models: [] }]),
      ["opencode"],
      async () => {
        throw new Error("vault locked")
      }
    )
    expect(out.providers[0].enabled).toBe(false)
  })
})

it("enriches a configured generic subscription with its declared protocol", async () => {
  const snapshot = {
    providers: [{ id: "example:api", protocol: "openai", baseUrl: "", enabled: false, models: [] }],
    aliases: [],
    generatedAtMs: 1,
  }
  const result = await enrichSnapshotWithSubscriptionCreds(snapshot, ["example:api"], async () => ({
    apiKey: "vault-key",
    baseURL: "https://example.test/v1",
    protocol: "anthropic",
  }))
  expect(result.providers[0]).toMatchObject({
    protocol: "anthropic",
    apiKey: "vault-key",
    enabled: true,
  })
})
describe("what a provider's requests are paid with", () => {
  afterEach(() => unregisterSubscriptionProvidersByPlugin("example"))

  it("is published for configured providers and for a plan without a settings row", async () => {
    const plan = (id: string) =>
      registerPluginSubscriptionProvider(
        {
          id,
          name: id,
          baseUrl: "https://example.com/v1",
          protocol: "openai",
          models: ["test-model"],
          billingMode: "subscription",
        },
        "example"
      )
    const configured = plan("configured")
    const signedInOnly = plan("signed-in-only")
    const { providers } = await buildEnrichedGatewaySnapshot(
      {
        providerSettings: {
          openai: { providerId: "openai", enabled: true, apiKey: "not-a-key" },
          groq: { providerId: "groq", enabled: true },
          [configured]: { providerId: configured, enabled: true },
        },
      } as unknown as AppSettings,
      1,
      undefined,
      { subscriptionRotationProviderIds: [signedInOnly] }
    )
    const billing = Object.fromEntries(providers.map((entry) => [entry.id, entry.billing]))
    expect(billing).toMatchObject({
      openai: "metered",
      groq: "metered",
      [configured]: "subscription",
      [signedInOnly]: "subscription",
    })
  })

  it("is the plan for a ChatGPT sign-in, and the key when one is saved", () => {
    const billingOf = (row: object) =>
      buildGatewaySnapshot(
        {
          providerSettings: {
            codex: { providerId: "codex", enabled: true, defaultModel: "m", ...row },
          },
        },
        1
      ).providers.find(({ id }) => id === "codex")?.billing
    expect(billingOf({})).toBe("metered")
    mockAccounts = { codex: true }
    expect(billingOf({})).toBe("subscription")
    expect(billingOf({ apiKey: "not-a-key" })).toBe("metered")
    mockAccounts = {}
  })
})

it("does not leave a managed subscription enabled when its vault is unavailable", async () => {
  const snapshot = {
    providers: [
      {
        id: "custom-api",
        protocol: "openai",
        baseUrl: "https://example.test/v1",
        enabled: true,
        models: [],
      },
    ],
    aliases: [],
    generatedAtMs: 1,
  }
  const result = await enrichSnapshotWithSubscriptionCreds(
    snapshot,
    ["custom-api"],
    async () => null
  )
  expect(result.providers[0].enabled).toBe(false)
})

it("reads independent provider vaults concurrently while preserving provider order", async () => {
  let finishFirst!: (value: { apiKey: string; baseURL: string }) => void
  const resolve = jest.fn((id: string) =>
    id === "first"
      ? new Promise<{ apiKey: string; baseURL: string }>((finish) => {
          finishFirst = finish
        })
      : Promise.resolve({ apiKey: "second-key", baseURL: "https://second.test/v1" })
  )
  const pending = enrichSnapshotWithSubscriptionCreds(
    { providers: [], aliases: [], generatedAtMs: 1 },
    ["first", "second"],
    resolve
  )
  expect(resolve.mock.calls.map(([id]) => id)).toEqual(["first", "second"])
  finishFirst({ apiKey: "first-key", baseURL: "https://first.test/v1" })
  expect((await pending).providers.map((provider) => provider.id)).toEqual(["first", "second"])
})

it("publishes the complete live model catalog and preserves independent limits and explicit false", () => {
  const result = buildGatewaySnapshot(
    {
      customProviders: [
        {
          id: "custom-gateway",
          customName: "Gateway",
          baseURL: "https://gateway.example/v1",
          apiKey: "k",
          enabled: true,
          apiProtocol: "openai",
          apiFlavor: "responses",
          customModels: ["fallback"],
          discoveredModels: [
            {
              id: "live",
              name: "Live model",
              contextLength: 128000,
              maxInputTokens: 100000,
              maxOutputTokens: 8192,
              supportsTools: false,
              supportsReasoning: true,
              supportsStreaming: true,
            },
          ],
        },
      ],
    } as unknown as SnapshotSettingsSlice,
    1
  )
  expect(result.providers[0]).toMatchObject({
    apiFlavor: "responses",
    models: ["fallback", "live"],
  })
  expect(result.providers[0].modelMetadata?.find((model) => model.id === "live")).toMatchObject({
    contextLength: 128000,
    maxInputTokens: 100000,
    maxOutputTokens: 8192,
    supportsTools: false,
    supportsReasoning: true,
  })
  expect(
    result.providers[0].modelMetadata?.find((model) => model.id === "fallback")
  ).not.toHaveProperty("maxOutputTokens")
})

it("publishes the operator's own model price, never a catalog guess (ADR-0253 §10)", () => {
  const result = buildGatewaySnapshot(
    {
      customProviders: [
        {
          id: "org-gateway",
          customName: "Org",
          baseURL: "https://org.example/v1",
          apiKey: "k",
          enabled: true,
          apiProtocol: "openai",
          customModels: ["set", "listed", "claude-sonnet-4-5"],
          customModelMetadata: {
            set: { pricing: { promptPer1M: 0.6, completionPer1M: 2.2, cachedInputPer1M: 0.1 } },
          },
          discoveredModels: [
            { id: "listed", pricing: { promptPer1M: 7.2, completionPer1M: 14.4, currency: "CNY" } },
            { id: "half", pricing: { promptPer1M: 1 } },
          ],
        },
      ],
    } as unknown as SnapshotSettingsSlice,
    1
  )
  const metadata = (id: string) =>
    result.providers[0].modelMetadata?.find((model) => model.id === id)
  expect(metadata("set")?.pricing).toEqual({
    promptPer1M: 0.6,
    completionPer1M: 2.2,
    cachedInputPer1M: 0.1,
  })
  // A listing in another currency is published in USD.
  expect(metadata("listed")?.pricing?.promptPer1M).toBeGreaterThan(0)
  expect(metadata("listed")?.pricing?.promptPer1M).toBeLessThan(7.2)
  // Half a price is no price; a model the catalog knows is not priced here.
  expect(metadata("half")).not.toHaveProperty("pricing")
  expect(metadata("claude-sonnet-4-5")).not.toHaveProperty("pricing")
})

it("uses Anthropic authentication while preserving explicit subscription headers and API flavor", async () => {
  const snapshot: GatewayRoutingSnapshot = { providers: [], aliases: [], generatedAtMs: 1 }
  const result = await enrichSnapshotWithSubscriptionCreds(
    snapshot,
    ["plugin:messages"],
    async () => ({
      apiKey: "key",
      baseURL: "https://gateway.example/v1",
      protocol: "anthropic",
      headers: { "x-region": "us" },
    })
  )
  expect(result.providers[0].transport).toEqual({
    authScheme: "x-api-key",
    staticHeaders: [["x-region", "us"]],
  })
  const responses = await enrichSnapshotWithSubscriptionCreds(
    snapshot,
    ["plugin:responses"],
    async () => ({
      apiKey: "key",
      baseURL: "https://gateway.example/v1",
      protocol: "openai",
      apiFlavor: "responses",
    })
  )
  expect(responses.providers[0].apiFlavor).toBe("responses")
})

it("projects supportedEndpoints and supportsDecisions into gateway model metadata", () => {
  const meta = gatewayModelMetadata(
    {
      customProviders: [
        {
          id: "aiden-8788",
          name: "Aiden 8788",
          enabled: true,
          protocol: "openai",
          baseURL: "http://127.0.0.1:8788/v1",
          discoveredModels: [
            {
              id: "gemini-decision-2",
              supportsDecisions: true,
              supportedEndpoints: ["/api/v1/systemone"],
              supportsStreaming: false,
              supportsVision: true,
            },
          ],
        } as never,
      ],
    },
    "aiden-8788",
    "gemini-decision-2"
  )
  expect(meta).toMatchObject({
    id: "gemini-decision-2",
    supportsDecisions: true,
    supportedEndpoints: ["/api/v1/systemone"],
    supportsStreaming: false,
    supportsVision: true,
  })
})

const customProvider = (id: string, fields: Partial<CustomProviderSettings> = {}) =>
  ({
    id,
    providerId: id,
    isCustom: true,
    customName: id,
    apiProtocol: "openai",
    baseURL: `https://${id}.example.test/v1`,
    apiKey: `key-${id}`,
    enabled: true,
    customModels: ["m"],
    ...fields,
  }) as CustomProviderSettings

const builtIn = (id: string, fields: Partial<UserProviderSettings> = {}) => ({
  [id]: { providerId: id, apiKey: `key-${id}`, enabled: true, ...fields } as UserProviderSettings,
})

const routing = (fields: Partial<RoutingConfig>): RoutingConfig => ({
  ...DEFAULT_ROUTING_CONFIG,
  ...fields,
})

const health = (fields: Partial<ProviderHealthMetrics>): ProviderHealthMetrics => ({
  ...EMPTY_PROVIDER_HEALTH_METRICS,
  providerId: "p",
  ...fields,
})

describe("where a published key is sent", () => {
  const baseUrl = (slice: SnapshotSettingsSlice, id: string) =>
    buildGatewaySnapshot(slice, 1).providers.find((provider) => provider.id === id)?.baseUrl

  it.each([
    ["openai", "https://api.openai.com/v1"],
    ["anthropic", "https://api.anthropic.com/v1"],
    ["google", "https://generativelanguage.googleapis.com/v1beta"],
    ["mistral", "https://api.mistral.ai/v1"],
  ])("uses the official address of %s when only a key is entered", (id, url) => {
    expect(baseUrl({ providerSettings: builtIn(id) }, id)).toBe(url)
  })

  it("keeps the address the user entered", () => {
    const providerSettings = builtIn("openai", { baseURL: "https://relay.example.test/v1" })
    expect(baseUrl({ providerSettings }, "openai")).toBe("https://relay.example.test/v1")
  })

  it.each(["openai", "anthropic", "google"] as const)(
    "never sends the key of a custom %s-protocol provider to the vendor",
    (apiProtocol) => {
      const customProviders = [customProvider("relay", { apiProtocol, baseURL: "" })]
      expect(baseUrl({ customProviders }, "relay") ?? "").toBe("")
    }
  )
})

describe("models a provider is published with", () => {
  const models = (row: Partial<UserProviderSettings>) =>
    buildGatewaySnapshot({ providerSettings: builtIn("openai", row) }, 1).providers.find(
      (provider) => provider.id === "openai"
    )?.models

  it("is exactly the set the user turned on", () => {
    expect(models({ enabledModels: ["gpt-4o"], defaultModel: "gpt-4o" })).toEqual(["gpt-4o"])
  })

  it("is empty when the user turned every model off", () => {
    expect(models({ allModelsDisabled: true })).toEqual([])
  })
})

describe("what an entry carries for the planner", () => {
  afterEach(() => resetProviderRoutingRuntimeAdaptersForTesting())

  const metadata = {
    m: {
      contextLength: 64_000,
      maxOutputTokens: 1_000,
      supportsVision: false,
      supportsTools: true,
      pricing: { promptPer1M: 2, completionPer1M: 6 },
    },
    free: { pricing: { promptPer1M: 0, completionPer1M: 0 } },
  } as unknown as CustomProviderSettings["customModelMetadata"]

  const entries = (slice: SnapshotSettingsSlice = {}, profile?: SnapshotProfileMeta) =>
    buildGatewaySnapshot(
      {
        customProviders: [
          customProvider("acme", {
            customModels: ["m", "free", "plain"],
            customModelMetadata: metadata,
          }),
        ],
        modelMappings: [
          mapping("fast", [
            { providerId: "acme", modelId: "m" },
            { providerId: "acme", modelId: "free" },
            { providerId: "acme", modelId: "plain" },
          ]),
        ],
        ...slice,
      },
      10_000,
      profile
    ).aliases[0].entries

  it("reads the user's own model details, and says nothing about what is not declared", () => {
    const [declared, , plain] = entries()
    expect(declared.capabilities).toMatchObject({ tools: true, vision: false, streaming: true })
    // The window minus the room the answer needs.
    expect(declared.capabilities?.contextTokens).toBe(63_000)
    expect(plain.capabilities?.tools).toBeUndefined()
    expect(plain.capabilities?.vision).toBeUndefined()
    // The planner takes a window it is given as known, and would refuse the pair.
    expect(plain.capabilities?.contextTokens).toBeUndefined()
  })

  it("publishes a price of zero as a price, and no price as unknown", () => {
    const [declared, free, plain] = entries()
    expect(declared).toMatchObject({ pricingPer1M: 4, inputPer1M: 2, outputPer1M: 6 })
    expect(free).toMatchObject({ pricingPer1M: 0, inputPer1M: 0, outputPer1M: 0 })
    expect(plain.pricingPer1M).toBeUndefined()
  })

  it("has no latency or health for a provider nothing was measured on", () => {
    expect(entries()[0].latencyMs).toBeUndefined()
    expect(entries()[0].health).toBeUndefined()
    setProviderRoutingRuntimeAdapters({ getHealthMetrics: () => health({}) })
    expect(entries()[0].latencyMs).toBeUndefined()
    expect(entries()[0].health).toEqual({
      requests: 0,
      successRate: 1,
      latencyMs: undefined,
      lastErrorAtMs: undefined,
    })
  })

  it("prefers the health of the model over that of its provider", () => {
    setProviderRoutingRuntimeAdapters({
      getHealthMetrics: () => health({ totalRequests: 90, successRate: 0.9, latencyP50: 400 }),
      getDeploymentHealth: (key) =>
        key === "acme::m"
          ? health({ totalRequests: 5, successRate: 0.2, latencyP95: 900, lastErrorAt: 77 })
          : undefined,
    })
    const [sick, healthy] = entries()
    expect(sick.health).toEqual({
      requests: 5,
      successRate: 0.2,
      latencyMs: 900,
      lastErrorAtMs: 77,
    })
    expect(healthy.health).toMatchObject({ requests: 90, successRate: 0.9 })
  })

  it("publishes an open breaker with an end, so a request can close it again", () => {
    setProviderRoutingRuntimeAdapters({
      getDeploymentCircuitBreakerState: (key) => (key === "acme::m" ? "open" : "closed"),
    })
    const routingConfig = routing({
      circuitBreaker: { enabled: true, cooldownMs: 5_000 } as RoutingConfig["circuitBreaker"],
    })
    const [open, closed] = entries({ routingConfig })
    expect(open).toMatchObject({ available: true, circuitOpenUntilMs: 15_000 })
    expect(closed.circuitOpenUntilMs).toBeUndefined()
  })

  it("keeps a provider whose key was refused out until the key changes", () => {
    const refused = { usageCount: 1, errorCount: 1, lastUsed: 1, refusedAt: 1 }
    const [entry] = entries({
      customProviders: [
        customProvider("acme", { apiKey: "bad", apiKeyUsageStats: { bad: refused } }),
      ],
    })
    expect(entry).toMatchObject({ available: true, circuitOpenUntilMs: Number.MAX_SAFE_INTEGER })
  })

  it("marks a provider that cannot be used, and one whose sign-in nobody checked as usable", () => {
    expect(entries()[0].available).toBe(true)
    setProviderRoutingRuntimeAdapters({ getProviderReadiness: () => "needs_setup" })
    expect(entries()[0].available).toBe(false)
    resetProviderRoutingRuntimeAdaptersForTesting()
    const disabled = { deploymentId: "d", enabled: false }
    expect(entries({}, { profileVersion: 1, byLegacyId: { acme: disabled } })[0]).toMatchObject({
      deploymentId: "d",
      available: false,
    })
  })

  it("asks the breaker about the model, not about its provider", () => {
    const asked: string[] = []
    setProviderRoutingRuntimeAdapters({
      getDeploymentCircuitBreakerState: (key) => {
        asked.push(key)
        return "closed"
      },
    })
    entries()
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.filter((key) => key.endsWith("::*"))).toEqual([])
  })

  it("marks a model the user turned off as unavailable, wherever an alias names it", () => {
    const customProviders = [customProvider("acme", { enabledModels: ["m"], defaultModel: "m" })]
    expect(
      entries({ customProviders }).map(({ modelId, available }) => [modelId, available])
    ).toEqual([
      ["m", true],
      ["free", false],
      ["plain", false],
    ])
  })

  it("marks the models the user keeps out of Auto", () => {
    const customProviders = [
      customProvider("acme", { customModels: ["m", "free"], autoExcludedModels: ["free"] }),
    ]
    expect(entries({ customProviders }).map((entry) => entry.autoExcluded)).toEqual([
      undefined,
      true,
      undefined,
    ])
  })
})

describe("the routing policy the gateway follows", () => {
  afterEach(() => resetProviderRoutingRuntimeAdaptersForTesting())

  const customProviders = [
    customProvider("cloud"),
    customProvider("home", { baseURL: "http://127.0.0.1:11434/v1" }),
  ]
  const policyOf = (slice: SnapshotSettingsSlice, now = 1) =>
    buildGatewaySnapshot({ customProviders, ...slice }, now).routingPolicy!
  // Provider ids are typed as the built-in names, and a custom one is as valid.
  const auto = (fields: object) =>
    ({ enabled: true, ...fields }) as NonNullable<SnapshotSettingsSlice["autoRouting"]>

  it("says which providers stay on this network", () => {
    const { providers } = buildGatewaySnapshot({ customProviders }, 1)
    const locality = Object.fromEntries(providers.map((entry) => [entry.id, entry.locality]))
    expect(locality).toMatchObject({ cloud: "remote", home: "local" })
  })

  it("always carries the data policy, with both exclusion lists as one", () => {
    expect(policyOf({}).dataPolicy).toEqual({ locality: "any", excludedProviderIds: [] })
    expect(
      policyOf({
        autoRouting: auto({
          excludedProviders: ["cloud", "groq"],
          dataPolicy: {
            locality: "local-only",
            allowedProviderIds: ["home"],
            excludedProviderIds: ["cloud"],
          },
        }),
      }).dataPolicy
    ).toEqual({
      locality: "local-only",
      allowedProviderIds: ["home"],
      excludedProviderIds: ["cloud", "groq"],
    })
  })

  it("carries thresholds, tiers, categories, preferences and the price ceiling", () => {
    const strong = { providerId: "cloud", modelId: "m" }
    const weak = { providerId: "home", modelId: "m" }
    const policy = policyOf({
      autoRouting: auto({
        thresholds: { balanced: 0.2, powerful: 0.5 },
        candidateAliases: ["smart"],
        categoryAliases: { coding: "smart" },
        fallbackTier: "fast",
        preferredProviders: ["home"],
        maxCostPerRequest: 25,
      }),
      difficultyRouting: { enabled: true, threshold: 0.4, strongModel: strong, weakModel: weak },
    })
    expect(policy.auto).toMatchObject({
      strategy: "reliability",
      thresholds: { balanced: 0.2, powerful: 0.5 },
      candidateAliases: ["smart"],
      categoryAliases: { coding: "smart" },
      fallback: { alias: "fast" },
      difficulty: { threshold: 0.4, strong, weak },
    })
    expect(policy).toMatchObject({ preferredProviders: ["home"], maxCostPerRequestUsd: 0.25 })
  })

  it("publishes a plugin's strategy by name, for the gateway to say it cannot run it", () => {
    const strategy = "plugin:private-selector" as RoutingConfig["strategy"]
    expect(policyOf({ routingConfig: routing({ strategy }) }).auto.strategy).toBe(strategy)
  })

  it("lists every model Auto may use once, ranked for each tier", () => {
    const { catalog } = policyOf({
      autoRouting: auto({}),
      providerSettings: { anthropic: { enabled: false } as UserProviderSettings },
    }).auto
    expect(catalog?.entries.map((entry) => entry.providerId).sort()).toEqual(["cloud", "home"])
    // Nobody chose these models, so the size their ids usually mean counts.
    expect(catalog?.entries.map((entry) => entry.capabilities?.contextTokens)).toEqual([
      120_000, 120_000,
    ])
    for (const tier of ["fast", "balanced", "powerful"] as const) {
      expect([...catalog![tier]].sort()).toEqual([0, 1])
    }
  })

  it("allows no fallback when the user turned fallback off", () => {
    expect(policyOf({}).maxFallbackAttempts).toBe(3)
    expect(policyOf({ routingFallbackEnabled: false }).maxFallbackAttempts).toBe(0)
  })

  it("publishes a limit with what was used and when the day starts over", () => {
    setProviderRoutingRuntimeAdapters({
      getRate: () => ({ rpm: 4, tpm: 900 }),
      getTodaySpend: () => 1.5,
    })
    const now = new Date(2026, 5, 10, 18, 30).getTime()
    const constraint = { providerId: "cloud", enabled: true, maxRequestsPerMinute: 10 }
    const gone = { providerId: "removed", enabled: true, maxRequestsPerMinute: 1 }
    const { providerConstraints } = policyOf(
      {
        routingConfig: routing({
          providerConstraints: [constraint, gone] as RoutingConfig["providerConstraints"],
        }),
      },
      now
    )
    expect(providerConstraints).toEqual([
      expect.objectContaining({
        providerId: "cloud",
        maxRequestsPerMinute: 10,
        currentRequestsPerMinute: 4,
        currentTokensPerMinute: 900,
        currentDailyCost: 1.5,
        dailyCostResetsAtMs: new Date(2026, 5, 11).getTime(),
      }),
    ])
  })
})
