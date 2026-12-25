/**
 * Plugin SDK helpers for discovery sources (ADR-0279).
 *
 * `defineDiscoverySource` is a pure typesafety pass-through for
 * `manifest.discoverySources[]` entries. `discoveryFailure` builds the error an
 * adapter throws when it knows why a read failed.
 */

import type {
  DiscoveryFailure,
  DiscoveryFailureReason,
  PluginDiscoverySourceDef,
} from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"

export function defineDiscoverySource(def: PluginDiscoverySourceDef): PluginDiscoverySourceDef {
  return def
}

/**
 * The page shows its own text for `reason`. `message` goes to the plugin log
 * only, so it can name what was wrong with the output.
 */
export function discoveryFailure(
  reason: DiscoveryFailureReason,
  message: string = reason
): DiscoveryFailure {
  return Object.assign(new Error(message), { reason })
}
