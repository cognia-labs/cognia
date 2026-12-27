/**
 * What routing reads from the circuit breakers. They are kept per deployment
 * and judged that way: a failing model says nothing about its provider's other
 * models. After its cooldown a breaker lets one request through to test the
 * model, and until that one ends it still counts as open for everybody else.
 */

import type { CircuitBreakerStateValue } from "@cognia/provider-types/circuit-breaker"

import { deploymentKeyFor, useCircuitBreakerStore } from "@/stores/settings/circuit-breaker-store"
import { useInFlightStore } from "@/stores/settings/in-flight-store"

export function deploymentBreakerState(deploymentKey: string): CircuitBreakerStateValue {
  const { enabled, getDeploymentState } = useCircuitBreakerStore.getState()
  if (!enabled) return "closed"
  const state = getDeploymentState(deploymentKey)
  return state === "half-open" &&
    useInFlightStore.getState().getDeploymentInFlight(deploymentKey) > 0
    ? "open"
    : state
}

/** The breaker of the requests nobody knows the model of. No model's own breaker counts here. */
export function providerBreakerState(providerId: string): CircuitBreakerStateValue {
  return deploymentBreakerState(deploymentKeyFor(providerId))
}
