/**
 * What the settings say about a provider as a whole: whether it is switched on,
 * whether it still exists, and whether its requests stay on this network.
 */

import { isLocalEngineURL } from "@cognia/provider-core/providers/local-hostname"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import { getAllProviders } from "@cognia/provider-types/provider"
import { findCustomProvider, type ProviderModelSources } from "./provider-model-catalog"

/**
 * `missing` is an id nothing defines any more: a removed custom provider, an
 * unloaded plugin, a name from another device. `needs_setup` is confirmed by a
 * check. `unknown` means the check has no answer yet or this host has none.
 */
export type ProviderState = "ready" | "unknown" | "needs_setup" | "disabled" | "missing"

/** What the host knows about sign-in and keys. */
export type ProviderReadiness = Extract<ProviderState, "ready" | "unknown" | "needs_setup">

export function resolveProviderState(
  providerId: string,
  sources: ProviderModelSources,
  readiness: (providerId: string) => ProviderReadiness
): ProviderState {
  const row = findCustomProvider(providerId, sources) ?? sources.providerSettings?.[providerId]
  if (row?.enabled === false) return "disabled"
  if (!findCustomProvider(providerId, sources) && !getAllProviders()[providerId]) return "missing"
  return readiness(providerId)
}

/** Whether a routed request may be sent to a provider in this state. */
export function isProviderUsable(state: ProviderState): boolean {
  return state === "ready" || state === "unknown"
}

/**
 * Whether requests to this provider stay on the device or its private network.
 *
 * The address decides, not the name: `ollama` can point at a rented server, and
 * a custom provider can be a model on this machine. A built-in cloud provider
 * or relay never counts, even at a local address, because it forwards.
 */
export function isLocalProvider(providerId: string, sources: ProviderModelSources): boolean {
  const custom = findCustomProvider(providerId, sources)
  if (!custom && !isLocalProviderName(providerId)) return false
  return isLocalEngineURL(
    (custom ?? sources.providerSettings?.[providerId])?.baseURL?.trim() ||
      getAllProviders()[providerId]?.defaultBaseURL
  )
}
