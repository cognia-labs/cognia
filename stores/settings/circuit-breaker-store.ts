"use client"

/**
 * Provider circuit-breaker store (ADR-0043).
 *
 * Per-DEPLOYMENT fault tolerance (`providerId::modelId[::keyId]` keys — see
 * `types/provider/deployment.ts`). `record{Success,Failure}` (from
 * `lib/claude/provider-telemetry.ts`) drive the pure FSM in
 * `@cognia/provider-core/providers/circuit-breaker-machine`; routing reads the
 * result through `lib/ai/routing/breaker-state.ts`. When `enabled` is false
 * records do nothing. It is on by default. In-memory only (non-persisted).
 */

import { create } from "zustand"

import {
  currentStateValue,
  recordFailure as machineRecordFailure,
  recordSuccess as machineRecordSuccess,
} from "@cognia/provider-core/providers/circuit-breaker-machine"
import {
  deploymentKeyOf,
  DEPLOYMENT_MODEL_WILDCARD,
  providerIdOfDeploymentKey,
} from "@cognia/provider-types/deployment"
import {
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  INITIAL_CIRCUIT_BREAKER_STATE,
  type CircuitBreakerConfig,
  type CircuitBreakerStateValue,
  type CircuitBreakerStoreState,
  type ProviderCircuitBreaker,
} from "@cognia/provider-types/circuit-breaker"

export type { CircuitBreakerConfig, CircuitBreakerStateValue }

/**
 * The store extends the canonical `CircuitBreakerStoreState` with the global
 * enable flag and the default config the settings UI binds to.
 */
interface CircuitBreakerStore extends CircuitBreakerStoreState {
  enabled: boolean
  settings: CircuitBreakerConfig
  setEnabled: (enabled: boolean) => void
  /** The persisted defaults; a field they leave out has the built-in value. */
  setSettings: (config: Partial<CircuitBreakerConfig>) => void
}

/** Store key for a record; unencodable ids fall back to the raw providerId. */
export function deploymentKeyFor(
  providerId: string,
  opts?: { modelId?: string; keyId?: string }
): string {
  return (
    deploymentKeyOf({
      providerId,
      modelId: opts?.modelId ?? DEPLOYMENT_MODEL_WILDCARD,
      ...(opts?.keyId !== undefined ? { keyId: opts.keyId } : {}),
    }) ?? providerId
  )
}

export function keyBelongsToProvider(key: string, providerId: string): boolean {
  return key === providerId || providerIdOfDeploymentKey(key) === providerId
}

function ensureBreaker(
  breakers: Record<string, ProviderCircuitBreaker>,
  deploymentKey: string,
  providerId: string
): ProviderCircuitBreaker {
  return (
    breakers[deploymentKey] ?? {
      providerId,
      deploymentKey,
      state: { ...INITIAL_CIRCUIT_BREAKER_STATE },
    }
  )
}

export const useCircuitBreakerStore = create<CircuitBreakerStore>((set, get) => ({
  enabled: false,
  settings: DEFAULT_CIRCUIT_BREAKER_CONFIG,
  breakers: {},

  setEnabled: (enabled) => set({ enabled }),
  setSettings: (config) => set({ settings: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG, ...config } }),

  getDeploymentState: (deploymentKey) => {
    const s = get()
    const b = s.breakers[deploymentKey]
    if (!b) return "closed"
    return currentStateValue(b.state, s.settings, Date.now())
  },

  recordSuccess: (providerId, opts) => {
    if (!get().enabled) return
    const key = deploymentKeyFor(providerId, opts)
    set((s) => {
      const b = ensureBreaker(s.breakers, key, providerId)
      const state = machineRecordSuccess(b.state, s.settings, Date.now())
      return { breakers: { ...s.breakers, [key]: { ...b, state } } }
    })
  },

  recordFailure: (providerId, opts) => {
    if (!get().enabled) return
    const key = deploymentKeyFor(providerId, opts)
    set((s) => {
      const b = ensureBreaker(s.breakers, key, providerId)
      const state = machineRecordFailure(b.state, s.settings, Date.now(), {
        retryAfterMs: opts?.retryAfterMs,
      })
      return { breakers: { ...s.breakers, [key]: { ...b, state } } }
    })
  },

  resetBreaker: (providerId) =>
    set((s) => {
      const breakers = { ...s.breakers }
      for (const [key, b] of Object.entries(s.breakers)) {
        if (!keyBelongsToProvider(key, providerId)) continue
        breakers[key] = { ...b, state: { ...INITIAL_CIRCUIT_BREAKER_STATE } }
      }
      return { breakers }
    }),

  resetAll: () => set({ breakers: {} }),
}))
