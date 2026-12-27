/**
 * The user's data policy, as one question: may Cognia pick this provider by
 * itself?
 *
 * The policy is stored with Auto's settings but binds every choice Cognia makes
 * without the user: Auto, aliases, fallbacks and background work, whether or not
 * Auto is on. It does not bind a pair the user named for the feature at hand, so
 * callers ask only about providers nobody named.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { ProviderModelSources } from "@cognia/provider-routing/provider-model-catalog"
import { isProviderAllowedByDataPolicy } from "@cognia/provider-routing/provider-routing-engine"
import { isLocalProvider } from "@cognia/provider-routing/provider-state"

export type DataPolicySettings = Pick<AppSettings, "autoRouting"> & ProviderModelSources

export function mayCogniaPickProvider(
  providerId: string,
  settings: DataPolicySettings | null | undefined
): boolean {
  return isProviderAllowedByDataPolicy(
    providerId,
    settings?.autoRouting?.dataPolicy,
    settings?.autoRouting?.excludedProviders,
    (id) => isLocalProvider(id, settings ?? {})
  )
}
