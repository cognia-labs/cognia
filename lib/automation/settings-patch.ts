import type { AutomationSettings, AutomationSettingsPatch, Tier } from "./client"

/**
 * Show a change before the host has confirmed it. The same rule the host
 * applies (RFC 7396): objects merge, `null` removes, anything else replaces.
 */
export function applySettingsPatch(
  settings: AutomationSettings,
  patch: AutomationSettingsPatch
): AutomationSettings {
  return mergePatch(settings, patch) as AutomationSettings
}

function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return patch
  const merged: Record<string, unknown> = isRecord(target) ? { ...target } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (value === null) delete merged[key]
    else merged[key] = mergePatch(merged[key], value)
  }
  return merged
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The tier the host applies to a source or plugin. `off` there means "follow
 * the default tier", never "denied": the Rust gate's `effective_tier`.
 */
export function effectiveTier(settings: AutomationSettings, tier: Tier): Tier {
  return tier === "off" ? settings.defaultTier : tier
}
