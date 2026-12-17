/**
 * Moved to `@cognia/plugin-contract`, which owns the plugin contract.
 * This re-export keeps host imports of `@/lib/automation/types` working.
 */
export * from "@cognia/plugin-contract/lib/automation/types"

import type { Capabilities as PluginCapabilities } from "@cognia/plugin-contract/lib/automation/types"

/** This version is negotiated only by the host. It grants no new plugin operation. */
export interface Capabilities extends PluginCapabilities {
  operations?: NonNullable<PluginCapabilities["operations"]> & {
    strictBackgroundWindow?: number
    strictBackgroundWindowSlots?: number
    strictBackgroundWindowFind?: number
  }
}
