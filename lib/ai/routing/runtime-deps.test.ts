/**
 * Regression coverage for the routing runtime-adapter bridge. The defect this
 * guards against: telemetry/settings are written to the live stores every turn
 * but the engine read inert defaults because nothing installed these adapters
 * (the `75de5d7a` refactor). Each getter here MUST reflect a live store mutation.
 */

import { buildRoutingRuntimeAdapters, watchSemanticRoutingProvider } from "./runtime-deps"
import { getEmbeddingSdkLoader } from "@cognia/provider-embedding/embedding-sdk"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"
import { useCircuitBreakerStore } from "@/stores/settings/circuit-breaker-store"
import { useProviderCostMirrorStore } from "@/stores/settings/provider-cost-mirror-store"
import { useRateLimitStore } from "@/stores/settings/rate-limit-store"
import { useInFlightStore } from "@/stores/settings/in-flight-store"
import { useSettingsStore } from "@/stores/settings"
import {
  pinSessionDeployment,
  __resetForTesting as resetAffinity,
} from "@cognia/provider-routing/session-affinity-store"
import { deploymentKeyOf } from "@cognia/provider-types/deployment"
import { localDayString } from "@/lib/db/provider-cost-daily"

jest.mock("@/lib/db/tool-routes", () => ({
  listEnabledToolRoutes: jest.fn(async () => [
    { id: "r1", kind: "tool", refId: "t", utterances: [] },
  ]),
  cacheToolRouteEmbeddings: jest.fn(async () => {}),
}))
jest.mock("@cognia/provider-embedding/embedding", () => ({
  generateEmbeddings: jest.fn(() => {
    throw new Error("cloud adapter received local request")
  }),
}))
jest.mock("@cognia/provider-embedding/embedding-sdk", () => ({
  getEmbeddingSdkLoader: jest.fn(() => jest.fn(async () => ({}))),
}))
jest.mock("@cognia/transformers-runtime", () => ({ getTransformersManager: jest.fn() }))
jest.mock("@cognia/vector/embedding", () => ({
  generateEmbeddings: jest.fn(async (texts: string[]) => ({
    embeddings: texts.map(() => [1, 0]),
  })),
}))
jest.mock("@/lib/ai/routing/difficulty-judge", () => ({
  judgeDifficulty: jest.fn(async () => ({ tier: "fast" })),
}))
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: jest.fn(() => ({ complete: jest.fn() })),
}))

import { listEnabledToolRoutes, cacheToolRouteEmbeddings } from "@/lib/db/tool-routes"
import { judgeDifficulty } from "@/lib/ai/routing/difficulty-judge"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"

const deployKey = (providerId: string, modelId: string) =>
  deploymentKeyOf({ providerId, modelId }) as string

beforeEach(() => {
  useHealthMetricsStore.getState().resetAll()
  useCircuitBreakerStore.getState().resetAll()
  useCircuitBreakerStore.getState().setEnabled(false)
  useProviderCostMirrorStore.getState().reset()
  useRateLimitStore.getState().reset()
  useInFlightStore.getState().__resetForTesting()
  resetAffinity()
  useSettingsStore.setState({ settings: undefined } as never)
  jest.clearAllMocks()
})

describe("buildRoutingRuntimeAdapters — health telemetry", () => {
  it("returns undefined for a never-recorded provider/deployment (no-info contract)", () => {
    const a = buildRoutingRuntimeAdapters()
    expect(a.getHealthMetrics!("openai")).toBeUndefined()
    expect(a.getDeploymentHealth!(deployKey("openai", "gpt-4o"))).toBeUndefined()
  })

  it("reflects recorded provider + deployment metrics", () => {
    useHealthMetricsStore.getState().record({
      providerId: "openai",
      modelId: "gpt-4o",
      success: true,
      latencyMs: 100,
    })
    const a = buildRoutingRuntimeAdapters()
    expect(a.getHealthMetrics!("openai")?.totalRequests).toBe(1)
    expect(a.getDeploymentHealth!(deployKey("openai", "gpt-4o"))?.totalRequests).toBe(1)
  })
})

describe("buildRoutingRuntimeAdapters — circuit breaker", () => {
  it("delegates state reads to the store", () => {
    const a = buildRoutingRuntimeAdapters()
    expect(a.getCircuitBreakerState!("openai")).toBe("closed")
    expect(a.getDeploymentCircuitBreakerState!(deployKey("openai", "gpt-4o"))).toBe("closed")
  })

  it("forwards the config sink into the store", () => {
    const a = buildRoutingRuntimeAdapters()
    a.setCircuitBreakerEnabled!(true)
    a.setCircuitBreakerSettings!({ failureThreshold: 7 })
    const store = useCircuitBreakerStore.getState()
    expect(store.enabled).toBe(true)
    expect(store.settings.failureThreshold).toBe(7)
  })
})

describe("buildRoutingRuntimeAdapters — sign-in state", () => {
  it("tells a provider with a key from one without, by the settings of the request", () => {
    const { getProviderReadiness } = buildRoutingRuntimeAdapters()
    const settings = {
      providerSettings: {
        openai: { providerId: "openai", enabled: true, defaultModel: "", apiKey: "sk" },
        groq: { providerId: "groq", enabled: true, defaultModel: "" },
      },
    }
    expect(getProviderReadiness!("openai", settings)).toBe("ready")
    expect(getProviderReadiness!("groq", settings)).toBe("needs_setup")
    expect(getProviderReadiness!("ollama", settings)).toBe("ready")
  })
})

describe("buildRoutingRuntimeAdapters — spend / rate / in-flight", () => {
  it("reads today-spend from the cost mirror", () => {
    useProviderCostMirrorStore.getState().reconcileProvider("openai", localDayString(), 2.5)
    expect(buildRoutingRuntimeAdapters().getTodaySpend!("openai")).toBeCloseTo(2.5)
  })

  it("reads provider + deployment rate windows", () => {
    useRateLimitStore.getState().record("openai", 50, Date.now(), { modelId: "gpt-4o" })
    const a = buildRoutingRuntimeAdapters()
    expect(a.getRate!("openai").rpm).toBeGreaterThanOrEqual(1)
    expect(a.getDeploymentRate!(deployKey("openai", "gpt-4o")).rpm).toBeGreaterThanOrEqual(1)
  })

  it("reads provider + deployment in-flight counts", () => {
    useInFlightStore.getState().begin("s1", "openai", { modelId: "gpt-4o" })
    const a = buildRoutingRuntimeAdapters()
    expect(a.getInFlight!("openai")).toBe(1)
    expect(a.getDeploymentInFlight!(deployKey("openai", "gpt-4o"))).toBe(1)
  })
})

describe("buildRoutingRuntimeAdapters — session affinity", () => {
  it("reads and releases session pins", () => {
    pinSessionDeployment("s1", deployKey("openai", "gpt-4o"))
    const a = buildRoutingRuntimeAdapters()
    expect(a.getSessionDeployment!("s1")).toBe(deployKey("openai", "gpt-4o"))
    a.releaseSessionDeployment!("s1")
    expect(a.getSessionDeployment!("s1")).toBeUndefined()
  })
})

describe("buildRoutingRuntimeAdapters — difficulty settings", () => {
  it("returns undefined when unset and the configured block when present", () => {
    expect(buildRoutingRuntimeAdapters().getDifficultyRoutingSettings!()).toBeUndefined()
    const difficultyRouting = {
      enabled: true,
      threshold: 0.4,
      strongModel: { providerId: "anthropic", modelId: "claude-opus-4-8" },
      weakModel: { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    }
    useSettingsStore.setState({ settings: { difficultyRouting } } as never)
    expect(buildRoutingRuntimeAdapters().getDifficultyRoutingSettings!()).toEqual(difficultyRouting)
  })
})

describe("buildRoutingRuntimeAdapters — difficulty judge wiring", () => {
  const judgeInput = {
    promptText: "anything",
    deterministicScore: 0.5,
    deterministicTier: "fast" as const,
    signalsOnly: {
      length: 0,
      code: 0,
      keywords: 0,
      structure: 0,
      attachments: 0,
      threadDepth: 0,
      tools: 0,
      effortFloor: 0,
    },
  }

  it("pins the judge to the configured router model", async () => {
    useSettingsStore.setState({
      settings: {
        autoRouting: {
          routerModel: { provider: "openai", model: "gpt-4o-mini", priority: 1 },
        },
      },
    } as never)
    await buildRoutingRuntimeAdapters().judgeDifficulty!(judgeInput)
    expect(buildUtilityLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({
        featureId: "routing-difficulty-judge",
        override: { providerOverride: "openai", model: "gpt-4o-mini" },
      })
    )
  })

  it("passes no override when no router model is configured", async () => {
    useSettingsStore.setState({ settings: { autoRouting: {} } } as never)
    await buildRoutingRuntimeAdapters().judgeDifficulty!(judgeInput)
    const args = jest.mocked(buildUtilityLlmClient).mock.calls.at(-1)?.[0]
    expect(args).not.toHaveProperty("override")
  })

  it("sizes the verdict cache from settings — disabled means zero TTL", async () => {
    useSettingsStore.setState({
      settings: { autoRouting: { enableCache: false, cacheTTL: 60 } },
    } as never)
    await buildRoutingRuntimeAdapters().judgeDifficulty!(judgeInput)
    expect(judgeDifficulty).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ cacheTtlMs: 0 })
    )

    useSettingsStore.setState({
      settings: { autoRouting: { enableCache: true, cacheTTL: 60 } },
    } as never)
    await buildRoutingRuntimeAdapters().judgeDifficulty!(judgeInput)
    expect(judgeDifficulty).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ cacheTtlMs: 60_000 })
    )
  })

  it("defaults to five minutes when no TTL is configured and forwards judge timeoutMs", async () => {
    useSettingsStore.setState({
      settings: { autoRouting: { judge: { enabled: true, timeoutMs: 250 } } },
    } as never)
    await buildRoutingRuntimeAdapters().judgeDifficulty!(judgeInput)
    expect(judgeDifficulty).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ cacheTtlMs: 300_000, timeoutMs: 250 })
    )
  })

  it("skips the cloud judge when local-only dataPolicy or excludedProviders forbids it", async () => {
    // Without a router model the utility client picks one, and the policy with it.
    jest
      .mocked(buildUtilityLlmClient)
      .mockImplementationOnce(
        jest.requireActual<typeof import("@/lib/ai/generation/utility-client")>(
          "@/lib/ai/generation/utility-client"
        ).buildUtilityLlmClient
      )
    useSettingsStore.setState({
      settings: {
        defaultProvider: "anthropic",
        autoRouting: {
          judge: { enabled: true },
          dataPolicy: { locality: "local-only" },
        },
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
      },
    } as never)
    expect(await buildRoutingRuntimeAdapters().judgeDifficulty!(judgeInput)).toBeNull()
    expect(judgeDifficulty).not.toHaveBeenCalled()

    useSettingsStore.setState({
      settings: {
        autoRouting: {
          routerModel: { provider: "openai", model: "gpt-4o-mini" },
          excludedProviders: ["openai"],
        },
      },
    } as never)
    // Naming the router model does not exempt it: the judge is Auto's own work.
    expect(await buildRoutingRuntimeAdapters().judgeDifficulty!(judgeInput)).toBeNull()
    expect(judgeDifficulty).not.toHaveBeenCalled()
  })
})

describe("buildRoutingRuntimeAdapters — semantic tool router deps", () => {
  it("does not install a compiler or settings watcher in an eager build", () => {
    expect(buildRoutingRuntimeAdapters().semanticToolRouterDeps?.prepare).toBeUndefined()
    expect(watchSemanticRoutingProvider()).toBeUndefined()
  })

  it("preloads only enabled providers on hydration or change and never starts a model", async () => {
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      NEXT_PUBLIC_COGNIA_LAZY_COMPILATION: "1",
    })
    const update = (enabled: boolean, provider?: string) => {
      const embedding = provider && { provider, model: "local" }
      useSettingsStore.setState({
        settings: { semanticToolRouting: { enabled, embedding } },
      } as never)
    }
    let stop: (() => void) | undefined
    try {
      update(false, "openai")
      stop = watchSemanticRoutingProvider()
      expect(getEmbeddingSdkLoader).not.toHaveBeenCalled()
      update(true, "lmstudio")
      update(true, "lmstudio")
      update(true, "google")
      update(false, "openai")
      stop?.()
      update(true, "cohere")
      expect(jest.mocked(getEmbeddingSdkLoader).mock.calls).toEqual([["lmstudio"], ["google"]])
      for (const { value: load } of jest.mocked(getEmbeddingSdkLoader).mock.results) {
        expect(load).toHaveBeenCalledTimes(1)
      }
      stop = watchSemanticRoutingProvider()
      expect(getEmbeddingSdkLoader).toHaveBeenLastCalledWith("cohere")
      update(true)
      const deps = buildRoutingRuntimeAdapters().semanticToolRouterDeps!
      await deps.prepare!("transformersjs")
      expect(getEmbeddingSdkLoader).toHaveBeenCalledTimes(3)
      expect(
        (await import("@cognia/transformers-runtime")).getTransformersManager
      ).not.toHaveBeenCalled()
      expect(
        (await import("@cognia/provider-embedding/embedding")).generateEmbeddings
      ).not.toHaveBeenCalled()
      expect((await import("@cognia/vector/embedding")).generateEmbeddings).not.toHaveBeenCalled()
      expect(listEnabledToolRoutes).not.toHaveBeenCalled()
    } finally {
      stop?.()
      env.restore()
    }
  })

  it("skips a cancelled cloud batch and still handles the next request", async () => {
    const deps = buildRoutingRuntimeAdapters().semanticToolRouterDeps!
    const cloud = await import("@cognia/provider-embedding/embedding")
    const request = { provider: "openai", model: "text-embedding-3-small" } as const
    const controller = new AbortController()
    const pending = deps.embed(["find files"], { ...request, abortSignal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(cloud.generateEmbeddings).not.toHaveBeenCalled()
    jest.mocked(cloud.generateEmbeddings).mockResolvedValueOnce({ embeddings: [[1, 2]] })
    await expect(deps.embed(["find files"], request)).resolves.toEqual([[1, 2]])
    expect(cloud.generateEmbeddings).toHaveBeenCalledTimes(1)
  })

  it("rejects a mixed batch before the cloud adapter receives any text", async () => {
    const deps = buildRoutingRuntimeAdapters().semanticToolRouterDeps!
    const cloud = await import("@cognia/provider-embedding/embedding")
    await expect(
      deps.embed(["find files", "alice@example.com"], {
        provider: "openai",
        model: "text-embedding-3-small",
      })
    ).rejects.toThrow("PII")
    expect(cloud.generateEmbeddings).not.toHaveBeenCalled()
  })

  it("wires listRoutes, embed and cacheRouteEmbeddings", async () => {
    const deps = buildRoutingRuntimeAdapters().semanticToolRouterDeps!
    expect(await deps.listRoutes()).toHaveLength(1)
    expect(listEnabledToolRoutes).toHaveBeenCalled()

    const embeddings = await deps.embed(["a", "b"], {
      provider: "transformersjs",
      model: "Xenova/all-MiniLM-L6-v2",
    })
    expect(embeddings).toEqual([
      [1, 0],
      [1, 0],
    ])

    await deps.cacheRouteEmbeddings("r1", [[1, 0]], "Xenova/all-MiniLM-L6-v2")
    expect(cacheToolRouteEmbeddings).toHaveBeenCalledWith("r1", [[1, 0]], "Xenova/all-MiniLM-L6-v2")
  })
})
