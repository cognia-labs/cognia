import type {
  CircuitBreakerConfig,
  CircuitBreakerStateValue,
} from "@cognia/provider-types/circuit-breaker"
import type { ProviderHealthMetrics } from "@cognia/provider-types/health-metrics"
import type {
  RoutingDifficultySignals,
  RoutingDifficultyTier,
} from "@cognia/provider-types/auto-router"
import type { ProviderModelSources } from "./provider-model-catalog"
import type { CredentialState } from "./provider-routing-engine"
import type { ProviderReadiness } from "./provider-state"
import type { DifficultyRoutingSettings, ToolRouteRecord } from "./routing-types"

export interface SemanticToolRouterRuntimeDeps {
  /** Dev-only chunk preparation. Never receives query text or accesses a model. */
  prepare?: (provider: string) => Promise<void>
  listRoutes: () => Promise<ToolRouteRecord[]>
  embed: (
    texts: string[],
    config: { provider: string; model: string; dimensions?: number; abortSignal?: AbortSignal }
  ) => Promise<number[][]>
  cacheRouteEmbeddings: (id: string, embeddings: number[][], model: string) => Promise<void>
}

export interface ProviderRoutingRuntimeAdapters {
  /**
   * Whether this host can sign in to a provider that is switched on. A host
   * that installs nothing answers `unknown`, which routing still tries.
   */
  getProviderReadiness?: (providerId: string, settings: ProviderModelSources) => ProviderReadiness
  /**
   * What a request to a provider signs in with when no conversation or engine
   * says otherwise. A host that installs nothing has good metered keys.
   */
  getCredential?: (providerId: string, settings: ProviderModelSources) => CredentialState
  getHealthMetrics?: (providerId: string) => ProviderHealthMetrics | undefined
  /** The breaker of requests whose model is unknown. A model's own is {@link getDeploymentCircuitBreakerState}. */
  getCircuitBreakerState?: (providerId: string) => CircuitBreakerStateValue
  getTodaySpend?: (providerId: string) => number
  getRate?: (providerId: string) => { rpm: number; tpm: number }
  getInFlight?: (providerId: string) => number
  getDeploymentHealth?: (deploymentKey: string) => ProviderHealthMetrics | undefined
  getDeploymentCircuitBreakerState?: (deploymentKey: string) => CircuitBreakerStateValue
  getDeploymentRate?: (deploymentKey: string) => { rpm: number; tpm: number }
  getDeploymentInFlight?: (deploymentKey: string) => number
  getSessionDeployment?: (sessionId: string) => string | undefined
  releaseSessionDeployment?: (sessionId: string) => void
  setCircuitBreakerEnabled?: (enabled: boolean) => void
  setCircuitBreakerSettings?: (settings: Partial<CircuitBreakerConfig>) => void
  getDifficultyRoutingSettings?: () => DifficultyRoutingSettings | undefined
  /**
   * Second-opinion difficulty classifier (ADR-0043 Phase 10).
   *
   * Hung off the runtime seam, not imported, so this package never depends on
   * an LLM client — the same reason pricing and capabilities are injected. A
   * host that installs nothing keeps a purely deterministic router, and the
   * engine only ever calls this for scores inside the uncertainty band.
   */
  judgeDifficulty?: (input: {
    promptText: string
    deterministicScore: number
    deterministicTier: RoutingDifficultyTier
    signalsOnly: RoutingDifficultySignals
  }) => Promise<{ tier: RoutingDifficultyTier; confidence?: number } | null>
  semanticToolRouterDeps?: SemanticToolRouterRuntimeDeps
}

type RequiredRoutingRuntimeAdapters = Required<
  Pick<
    ProviderRoutingRuntimeAdapters,
    | "getProviderReadiness"
    | "getCredential"
    | "getHealthMetrics"
    | "getCircuitBreakerState"
    | "getTodaySpend"
    | "getRate"
    | "getInFlight"
    | "getDeploymentHealth"
    | "getDeploymentCircuitBreakerState"
    | "getDeploymentRate"
    | "getDeploymentInFlight"
    | "getSessionDeployment"
    | "releaseSessionDeployment"
    | "setCircuitBreakerEnabled"
    | "setCircuitBreakerSettings"
    | "getDifficultyRoutingSettings"
  >
> &
  Pick<ProviderRoutingRuntimeAdapters, "semanticToolRouterDeps" | "judgeDifficulty">

function defaultAdapters(): RequiredRoutingRuntimeAdapters {
  return {
    getProviderReadiness: () => "unknown",
    getCredential: () => ({ plan: false, refused: false }),
    getHealthMetrics: () => undefined,
    getCircuitBreakerState: () => "closed",
    getTodaySpend: () => 0,
    getRate: () => ({ rpm: 0, tpm: 0 }),
    getInFlight: () => 0,
    getDeploymentHealth: () => undefined,
    getDeploymentCircuitBreakerState: () => "closed",
    getDeploymentRate: () => ({ rpm: 0, tpm: 0 }),
    getDeploymentInFlight: () => 0,
    getSessionDeployment: () => undefined,
    releaseSessionDeployment: () => {},
    setCircuitBreakerEnabled: () => {},
    setCircuitBreakerSettings: () => {},
    getDifficultyRoutingSettings: () => undefined,
  }
}

let adapters = defaultAdapters()

export function setProviderRoutingRuntimeAdapters(next: ProviderRoutingRuntimeAdapters): void {
  adapters = {
    ...adapters,
    ...next,
  }
}

export function resetProviderRoutingRuntimeAdaptersForTesting(): void {
  adapters = defaultAdapters()
}

export function getProviderRoutingRuntimeAdapters(): RequiredRoutingRuntimeAdapters {
  return adapters
}
