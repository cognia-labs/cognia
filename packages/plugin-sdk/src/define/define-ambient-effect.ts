/**
 * Plugin SDK helper for declarative full-viewport ambient effects
 * (`ambient-effect` capability): snowfall, drifting petals, stardust, or rain
 * rendered by the host's `<AmbientEffectLayer />`.
 */

import type { PluginAmbientEffectContribution } from "@cognia/plugin-contract/types/plugin/index"

export function defineAmbientEffect(
  effect: PluginAmbientEffectContribution
): PluginAmbientEffectContribution {
  return effect
}
