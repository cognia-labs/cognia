/**
 * Routing runtime adapters — the bridge that reconnects the isolated
 * `@cognia/provider-routing` engine to the host's live in-memory stores.
 *
 * The routing package reads all reliability telemetry, today-spend, rate
 * windows, in-flight counts, session affinity, the difficulty-router settings
 * and the semantic-tool-router deps through `getProviderRoutingRuntimeAdapters()`
 * (`@cognia/provider-routing/runtime-adapters`). Until a host installs them via
 * `setProviderRoutingRuntimeAdapters`, those getters return inert defaults
 * (health `undefined`, breaker `"closed"`, spend `0`, …) and the engine silently
 * degrades to priority-order routing.
 *
 * This builder returns the store-backed implementation, which
 * `installRoutingRuntime` installs on the desktop and the headless brain.
 *
 * The write side that FEEDS these stores is `lib/claude/provider-telemetry.ts`
 * (`recordProviderOutcome`, run after every turn).
 */

import type { ProviderRoutingRuntimeAdapters } from "@cognia/provider-routing/runtime-adapters"
import { DEFAULT_SEMANTIC_EMBEDDING } from "@cognia/provider-routing/routing-types"
import {
  getSessionDeployment,
  releaseSessionDeployment,
} from "@cognia/provider-routing/session-affinity-store"
import type { EmbeddingConfig } from "@cognia/provider-embedding/embedding"
import { getEmbeddingSdkLoader } from "@cognia/provider-embedding/embedding-sdk"
import { hasNoLeakingPiiDeep } from "@cognia/redact"

import { resolveProviderAvailability } from "@/lib/ai/model-options"
import { getProviderSignIns } from "@/lib/ai/provider-availability"
import { ccswitchApiKeyEnv } from "@/lib/ai/providers/ccswitch-relay-env"
import { deploymentBreakerState, providerBreakerState } from "@/lib/ai/routing/breaker-state"
import { mayCogniaPickProvider } from "@/lib/ai/routing/data-policy"
import { credentialState } from "@/lib/ai/routing/provider-credential"
import { useSettingsStore } from "@/stores/settings"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"
import { useCircuitBreakerStore } from "@/stores/settings/circuit-breaker-store"
import { useProviderCostMirrorStore } from "@/stores/settings/provider-cost-mirror-store"
import { useRateLimitStore } from "@/stores/settings/rate-limit-store"
import { useInFlightStore } from "@/stores/settings/in-flight-store"
import { cacheToolRouteEmbeddings, listEnabledToolRoutes } from "@/lib/db/tool-routes"

// Only import code. In particular, do not create a client, start a worker,
// download a model or inspect any query until an eligible send reaches embed.
async function prepareSemanticRouting(provider: string): Promise<void> {
  await Promise.all([
    import("@cognia/vector/embedding"),
    provider === "transformersjs"
      ? import("@cognia/transformers-runtime")
      : Promise.all([
          import("@cognia/provider-embedding/embedding"),
          getEmbeddingSdkLoader(provider)?.(),
        ]),
  ])
}

export function watchSemanticRoutingProvider() {
  if (process.env.NEXT_PUBLIC_COGNIA_LAZY_COMPILATION !== "1") return
  let previous: string | undefined
  function sync({ settings }: ReturnType<typeof useSettingsStore.getState>) {
    const routing = settings?.semanticToolRouting
    const provider = routing?.enabled
      ? (routing.embedding ?? DEFAULT_SEMANTIC_EMBEDDING).provider
      : undefined
    if (previous === provider) return
    previous = provider
    // Best effort. The send path retries if the dev server was unavailable.
    if (provider) void prepareSemanticRouting(provider).catch(() => undefined)
  }
  sync(useSettingsStore.getState())
  return useSettingsStore.subscribe(sync)
}

/**
 * Build the live-store-backed routing runtime adapters. Every getter is a thin
 * synchronous read of a zustand store's `getState()` (or a direct affinity-store
 * call), so consulting them on the send hot path never awaits.
 *
 * `getHealthMetrics` / `getDeploymentHealth` deliberately return `undefined`
 * (not an empty rollup) for a never-recorded provider/deployment so the engine
 * keeps priority order until rolling stats accrue — the documented "no-info"
 * contract that `buildRoutingEngineDeps` relies on.
 */
export function buildRoutingRuntimeAdapters(): ProviderRoutingRuntimeAdapters {
  return {
    // ---- Sign-in state: a switched-on provider without a key or an account
    // is skipped; one whose account has not been asked about is still tried.
    getProviderReadiness: (providerId, settings) =>
      resolveProviderAvailability(providerId, {
        providerSettings: settings.providerSettings,
        customProviders: settings.customProviders,
        signIns: getProviderSignIns(),
        ccSwitchKeyed: ccswitchApiKeyEnv(useSettingsStore.getState().settings) !== null,
      }).status,

    // ---- Who pays, and whether the provider still takes the credential ----
    getCredential: (providerId, settings) =>
      credentialState({ ...useSettingsStore.getState().settings, ...settings }, providerId),

    // ---- Health telemetry (raw read preserves the no-info `undefined`) -----
    getHealthMetrics: (providerId) => useHealthMetricsStore.getState().metrics[providerId],
    getDeploymentHealth: (deploymentKey) => {
      const store = useHealthMetricsStore.getState()
      if (!store.buckets[deploymentKey]) return undefined
      return store.getDeploymentMetrics(deploymentKey)
    },

    // ---- Circuit breaker (state + config sink) ----------------------------
    getCircuitBreakerState: providerBreakerState,
    getDeploymentCircuitBreakerState: deploymentBreakerState,
    setCircuitBreakerEnabled: (enabled) => useCircuitBreakerStore.getState().setEnabled(enabled),
    setCircuitBreakerSettings: (settings) =>
      useCircuitBreakerStore.getState().setSettings(settings),

    // ---- Durable today-spend mirror (dailyCostBudget) ---------------------
    getTodaySpend: (providerId) => useProviderCostMirrorStore.getState().getTodaySpend(providerId),

    // ---- Trailing-minute rate windows (RPM/TPM) ---------------------------
    getRate: (providerId) => useRateLimitStore.getState().getRate(providerId),
    getDeploymentRate: (deploymentKey) =>
      useRateLimitStore.getState().getDeploymentRate(deploymentKey),

    // ---- Concurrent in-flight counters (least-busy) -----------------------
    getInFlight: (providerId) => useInFlightStore.getState().getInFlight(providerId),
    getDeploymentInFlight: (deploymentKey) =>
      useInFlightStore.getState().getDeploymentInFlight(deploymentKey),

    // ---- Multi-turn session affinity --------------------------------------
    getSessionDeployment: (sessionId) => getSessionDeployment(sessionId),
    releaseSessionDeployment: (sessionId) => releaseSessionDeployment(sessionId),

    // ---- Difficulty router settings (RouteLLM-lite; opt-in, off by default)
    getDifficultyRoutingSettings: () => useSettingsStore.getState().settings?.difficultyRouting,

    // ---- Difficulty judge (opt-in INSIDE opted-in Auto routing) -----------
    //
    // Installed unconditionally; the settings gate lives in the engine, which
    // consults it only when `autoRouting.judge.enabled` is true AND the
    // deterministic score sits inside the uncertainty band. Building the
    // utility client lazily per call is deliberate: it is the user's own cheap
    // model, and resolving it at boot would freeze whatever was configured then.
    judgeDifficulty: async (input) => {
      const settings = useSettingsStore.getState().settings
      const autoRouting = settings?.autoRouting
      // The judge is Auto's own work: the data policy binds its configured model
      // too, unlike other background calls.
      const routerModel = autoRouting?.routerModel
      if (routerModel && !mayCogniaPickProvider(routerModel.provider, settings)) return null
      const [{ judgeDifficulty }, { buildUtilityLlmClient }] = await Promise.all([
        import("@/lib/ai/routing/difficulty-judge"),
        import("@/lib/ai/generation/utility-client"),
      ])
      const client = buildUtilityLlmClient({
        session: null,
        appSettings: settings,
        featureId: "routing-difficulty-judge",
        // A configured router model pins the judge to that provider:model;
        // without one the utility client's own cheap-model chain applies.
        ...(routerModel
          ? { override: { providerOverride: routerModel.provider, model: routerModel.model } }
          : {}),
      })
      if (!client) return null
      return judgeDifficulty(client, {
        promptText: input.promptText,
        deterministicTier: input.deterministicTier,
        // `enableCache === false` disables the judge's verdict cache entirely;
        // otherwise `cacheTTL` (seconds, settings unit) sizes it.
        cacheTtlMs: autoRouting?.enableCache === false ? 0 : (autoRouting?.cacheTTL ?? 300) * 1000,
        ...(autoRouting?.judge?.timeoutMs !== undefined
          ? { timeoutMs: autoRouting.judge.timeoutMs }
          : {}),
      })
    },

    // ---- Semantic tool router deps (opt-in, off by default) ----------------
    semanticToolRouterDeps: {
      prepare:
        process.env.NEXT_PUBLIC_COGNIA_LAZY_COMPILATION === "1"
          ? prepareSemanticRouting
          : undefined,
      listRoutes: () => listEnabledToolRoutes(),
      embed: async (texts, config) => {
        if (config.provider === "transformersjs") {
          const { generateEmbeddings: embedLocal } = await import("@cognia/vector/embedding")
          config.abortSignal?.throwIfAborted()
          return (await embedLocal(texts, { ...config, provider: "transformersjs" }, "")).embeddings
        }
        if (!hasNoLeakingPiiDeep(texts)) throw new Error("Semantic routing blocked by the PII gate")
        const { generateEmbeddings } = await import("@cognia/provider-embedding/embedding")
        config.abortSignal?.throwIfAborted()
        const result = await generateEmbeddings(texts, config as EmbeddingConfig)
        return result.embeddings
      },
      cacheRouteEmbeddings: (id, embeddings, model) =>
        cacheToolRouteEmbeddings(id, embeddings, model),
    },
  }
}
