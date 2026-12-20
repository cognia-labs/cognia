/**
 * Plugin SDK — `ambient-effect` capability surface.
 */

export { defineAmbientEffect } from "../define/define-ambient-effect"

export {
  applyPluginAmbientEffects,
  BUILTIN_AMBIENT_EFFECTS,
  contributionToAmbientEffect,
  getAmbientEffect,
  listAmbientEffects,
  resolveAmbientEffectId,
  revertPluginAmbientEffects,
  subscribeAmbientEffects,
} from "@cognia/plugin-contract/lib/appearance/ambient-effect-registry"

export type {
  ApplyPluginAmbientEffectsArgs,
  ApplyPluginAmbientEffectsResult,
} from "@cognia/plugin-contract/lib/appearance/ambient-effect-registry"

export type { PluginAmbientEffectContribution } from "@cognia/plugin-contract/types/plugin/plugin"
export type { AmbientEffectDef } from "@cognia/plugin-contract/types/appearance/seasonal"
