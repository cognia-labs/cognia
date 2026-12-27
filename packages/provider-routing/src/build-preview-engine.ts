/**
 * Routing-engine factory shared by the chat send path and the settings
 * routing-tab's test/preview panel.
 *
 * Assembles a `ProviderRoutingEngine` whose deps read the LIVE in-memory
 * stores (health metrics, circuit breaker, today-spend mirror, rate window)
 * plus the given `AppSettings` — exactly what `resolveSendOptions` uses, so a
 * preview answers "which provider WOULD the next send pick right now".
 * Models and their metadata come from the shared provider model catalog, read
 * when a rung needs them. The normal routing path performs no database or
 * network work; only contributed plugin selectors/filters may be awaited.
 */

import { ProviderRoutingEngine, type RoutingEngineDeps } from "./provider-routing-engine"
import { getSessionDeployment, releaseSessionDeployment } from "./session-affinity-store"
import { DEFAULT_ROUTING_CONFIG } from "@cognia/provider-types/model-mapping"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"
import {
  blendedPriceUsdPer1M,
  estimateCallCostUsd,
} from "@cognia/provider-core/providers/model-pricing"
import { getModelContextWindow } from "@cognia/provider-types/context-window"
import { getProviderRoutingRuntimeAdapters } from "./runtime-adapters"
// Side-effect import: registers the "difficulty" strategy so every engine
// (send path + preview panel) can resolve it by id.
import "./difficulty-router"
import type { ModelMapping, RoutingConfig } from "@cognia/provider-types/model-mapping"
import type { RoutingCandidateCapabilities } from "@cognia/provider-types/auto-router"
import {
  isAutoCandidate,
  isModelTurnedOff,
  listEnabledProviderIds,
  resolveModelMetadata,
  type ProviderModelSources,
} from "./provider-model-catalog"
import { isLocalProvider, isProviderUsable, resolveProviderState } from "./provider-state"
import { rankModelsForTier, type TierRankingInput } from "./tier-ranking"

/** The slice of AppSettings the engine deps actually read. */
export interface RoutingEngineSettings {
  modelMappings?: ModelMapping[]
  routingConfig?: RoutingConfig
  defaultProvider?: string
  providerSettings?: Record<string, UserProviderSettings>
  customProviders?: CustomProviderSettings[]
}

/** A ChatGPT-plan connection is usable only after an explicit provider selection. */
export function isSiwcRoutingProvider(settings: ProviderModelSources, id: string): boolean {
  const row =
    settings.customProviders?.find((provider) => provider.id === id) ??
    settings.providerSettings?.[id]
  return row?.apiProtocol === "chatgpt-siwc"
}

/** USD per 1M tokens, input and output blended, as every price limit in routing reads it. */
export function routingPrice(settings: RoutingEngineSettings) {
  return (providerId: string, modelId: string) =>
    blendedPriceUsdPer1M(resolveModelMetadata(providerId, modelId, settings).pricing)
}

/**
 * What the router knows a model can do. An absent flag is unknown.
 *
 * Streaming is a property of the wire protocol as much as of the model: every
 * provider is dispatched through a streaming call, so only metadata that says
 * otherwise rules it out.
 */
export function resolveRoutingCapabilities(
  sources: ProviderModelSources,
  providerId: string,
  modelId: string
): RoutingCandidateCapabilities {
  const metadata = resolveModelMetadata(providerId, modelId, sources)
  return {
    tools: metadata.supportsTools,
    vision: metadata.supportsVision,
    audio: metadata.supportsAudio,
    video: metadata.supportsVideo,
    reasoning: metadata.supportsReasoning,
    structuredOutput: metadata.supportsStructuredOutput,
    streaming: metadata.supportsStreaming ?? true,
    contextTokens: metadata.contextLength,
  }
}

/** Room kept for the answer. A small window keeps a third instead. */
const ANSWER_RESERVE_TOKENS = 8_000

/**
 * Tokens of input a model takes: its window minus room for the answer, or the
 * declared input limit when that is smaller. Undefined when neither is
 * declared, unless the caller asks for the size the id usually means.
 */
export function resolveUsableContextWindow(
  sources: ProviderModelSources,
  providerId: string,
  modelId: string,
  options?: { guess?: boolean }
): number | undefined {
  const { contextLength, maxInputTokens, maxOutputTokens } = resolveModelMetadata(
    providerId,
    modelId,
    sources
  )
  const window =
    contextLength ??
    (options?.guess && maxInputTokens === undefined ? getModelContextWindow(modelId) : undefined)
  if (window === undefined) return maxInputTokens
  const reserve = Math.min(ANSWER_RESERVE_TOKENS, window / 3, maxOutputTokens ?? Infinity)
  return Math.min(Math.floor(window - reserve), maxInputTokens ?? Infinity)
}

/**
 * The providers Auto may draw from: the ones known to be ready, then the ones
 * whose sign-in is not known here. The app default leads its group.
 */
function listRoutableProviders(settings: RoutingEngineSettings) {
  const { getProviderReadiness } = getProviderRoutingRuntimeAdapters()
  const ids = listEnabledProviderIds(settings).flatMap((id) => {
    if (isSiwcRoutingProvider(settings, id)) return []
    const state = resolveProviderState(id, settings, (providerId) =>
      getProviderReadiness(providerId, settings)
    )
    return isProviderUsable(state) ? [{ id, state }] : []
  })
  const rank = ({ id, state }: (typeof ids)[number]) =>
    (state === "ready" ? 0 : 2) + (id === settings.defaultProvider ? 0 : 1)
  return ids.sort((left, right) => rank(left) - rank(right))
}

/** What the tier ranking reads, for these settings on this host. */
export function tierRankingInput(settings: RoutingEngineSettings): TierRankingInput {
  const providers = listRoutableProviders(settings)
  return {
    sources: settings,
    providerIds: providers.map(({ id }) => id),
    unconfirmed: new Set(providers.flatMap(({ id, state }) => (state === "unknown" ? [id] : []))),
    priceOf: routingPrice(settings),
  }
}

/** Build the live-store-backed deps `resolveSendOptions` wires into the engine. */
export function buildRoutingEngineDeps(
  appSettings: RoutingEngineSettings,
  options?: { explicitProviderId?: string }
): RoutingEngineDeps {
  const runtime = getProviderRoutingRuntimeAdapters()
  return {
    // Real reliability telemetry (ADR-0043), fed per-turn by
    // `recordProviderOutcome`. A provider with zero recorded requests reports
    // `undefined` so the engine treats it as "no-info" and keeps priority
    // order until rolling stats accrue.
    getHealthMetrics: (id) => runtime.getHealthMetrics(id),
    getCircuitBreakerState: (id) => runtime.getCircuitBreakerState(id),
    isProviderAvailable: (id) => {
      if (isSiwcRoutingProvider(appSettings, id) && options?.explicitProviderId !== id) return false
      // The circuit breaker is not asked here: it is kept per model, and one
      // failing model must not take its provider's others away.
      return isProviderUsable(
        resolveProviderState(id, appSettings, (providerId) =>
          runtime.getProviderReadiness(providerId, appSettings)
        )
      )
    },
    getCredential: (id) => runtime.getCredential(id, appSettings),
    isProviderOffered: (id) => {
      const state = resolveProviderState(id, appSettings, () => "unknown")
      return state !== "disabled" && state !== "missing"
    },
    getPricing: routingPrice(appSettings),
    estimateCost: (providerId, modelId, tokens) =>
      estimateCallCostUsd({
        providerId,
        modelId,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        settings: appSettings,
      }),
    // Durable today-spend mirror (hydrated from Dexie at boot, incremented
    // per turn) — makes `dailyCostBudget` survive reloads.
    getTodaySpend: (id) => runtime.getTodaySpend(id),
    getContextWindow: (id, modelId, guess) =>
      resolveUsableContextWindow(appSettings, id, modelId, guess),
    // Trailing-minute RPM/TPM window (fed by recordProviderOutcome) — the
    // engine deprioritizes providers at their configured rate ceiling.
    getRate: (id) => runtime.getRate(id),
    // Concurrent in-flight turns (begin/settle around each send) — the
    // least-busy strategy's signal.
    getInFlight: (id) => runtime.getInFlight(id),

    // ---- Deployment granularity (providerId::modelId[::keyId] keys) ------
    getDeploymentHealth: (key) => runtime.getDeploymentHealth(key),
    getDeploymentCircuitBreakerState: (key) => runtime.getDeploymentCircuitBreakerState(key),
    getDeploymentRate: (key) => runtime.getDeploymentRate(key),
    getDeploymentInFlight: (key) => runtime.getDeploymentInFlight(key),
    // Session affinity (multi-turn stickiness; pinned by provider-telemetry).
    getSessionDeployment: (sessionId) =>
      runtime.getSessionDeployment(sessionId) ?? getSessionDeployment(sessionId),
    releaseSessionDeployment: (sessionId) => {
      runtime.releaseSessionDeployment(sessionId)
      releaseSessionDeployment(sessionId)
    },
    // Only installed when the host wired one. Absent → the engine's judge
    // branch is unreachable and routing stays purely deterministic.
    ...(runtime.judgeDifficulty ? { judgeDifficulty: runtime.judgeDifficulty } : {}),
    listCandidates: (tier) =>
      rankModelsForTier(tier, tierRankingInput(appSettings))
        .filter((model) => isAutoCandidate(model, appSettings))
        .map(({ providerId, modelId }) => ({ providerId, modelId })),
    isAutoCandidate: (providerId, modelId) => isAutoCandidate({ providerId, modelId }, appSettings),
    isModelTurnedOff: (providerId, modelId) => isModelTurnedOff(providerId, modelId, appSettings),
    getCapabilities: (id, modelId) => resolveRoutingCapabilities(appSettings, id, modelId),
    isLocalProvider: (id) => isLocalProvider(id, appSettings),
  }
}

/**
 * Assemble a routing engine over the given settings + live telemetry stores.
 *
 * `overrides` replace single deps. The inbound gateway uses it to fold its own
 * in-flight counts into `getInFlight`: the renderer stores only track
 * chat-plane turns, so a gateway decision would otherwise score every provider
 * as idle.
 */
export function buildRoutingEngine(
  appSettings: RoutingEngineSettings,
  options: { explicitProviderId?: string; overrides?: Partial<RoutingEngineDeps> } = {}
): ProviderRoutingEngine {
  return new ProviderRoutingEngine(
    appSettings.modelMappings ?? [],
    appSettings.routingConfig ?? DEFAULT_ROUTING_CONFIG,
    { ...buildRoutingEngineDeps(appSettings, options), ...options.overrides }
  )
}

/**
 * Bring the in-memory circuit-breaker store to the persisted routing config.
 * Called on the send path, so a settings change applies to the next request.
 * An absent `circuitBreaker` block leaves the switch and the defaults alone.
 */
export function applyCircuitBreakerSettings(
  routingConfig: import("@cognia/provider-types/model-mapping").RoutingConfig
): void {
  if (!routingConfig.circuitBreaker) return
  const { enabled, ...config } = routingConfig.circuitBreaker
  const runtime = getProviderRoutingRuntimeAdapters()
  runtime.setCircuitBreakerEnabled(enabled)
  runtime.setCircuitBreakerSettings(config)
}
