/**
 * Plugin recommendations from what the person actually uses.
 *
 * Usage comes from plugin telemetry (`lib/plugin/telemetry/`), which stays on
 * this device. A used plugin's runs count toward every capability it declares,
 * so heavy use of, say, media plugins makes other `media` plugins rank higher.
 * Scores grow with the logarithm of usage so one chatty plugin does not drown
 * everything else.
 *
 * Each recommendation carries the facts behind it, not prose: the surface that
 * shows one words it in the person's language.
 */

import type { PluginTelemetryRange, PluginUsageSummary } from "../telemetry/query"

/** The usage window. The reason shown to the person states it. */
export const RECOMMENDATION_RANGE: PluginTelemetryRange = "30d"

/** Runs in the window before a plugin counts as one the person uses often. */
export const OFTEN_USED_RUNS = 5

export interface PluginRecommendationCandidate {
  /** Source and id (`pluginEntryKey`): two sources can list one id. */
  key: string
  id: string
  capabilities: readonly string[]
}

export interface InstalledPluginCapabilities {
  id: string
  capabilities: readonly string[]
}

export interface PluginRecommendation {
  key: string
  score: number
  /** The shared capability that contributed most of the score. */
  capability: string
  /** The most used installed plugin with that capability. */
  usedPluginId: string
  /** That plugin's runs in the window. */
  usedRuns: number
}

export interface PluginRecommendationInput {
  /** Per-plugin usage over the window (`listPluginUsageSummaries`). */
  usage: readonly PluginUsageSummary[]
  /** Installed plugins, enabled or not; none of their ids is recommended. */
  installed: readonly InstalledPluginCapabilities[]
  candidates: readonly PluginRecommendationCandidate[]
}

const CAPABILITY_WEIGHT = 10

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Tool and command runs. A plugin's own `ctx.*` calls are left out: they also
 * come from background work nobody asked for, so they do not show use.
 */
function runsOf(summary: PluginUsageSummary): number {
  return summary.byChannel.tool + summary.byChannel.command
}

/**
 * Every candidate worth recommending, best first. Pure, and the same input in
 * any order gives the same list.
 */
export function rankPluginRecommendations(
  input: PluginRecommendationInput
): PluginRecommendation[] {
  const installed = new Map(input.installed.map((plugin) => [plugin.id, plugin]))
  const used = new Map<string, { runs: number; topId: string; topRuns: number }>()
  for (const summary of input.usage) {
    const runs = runsOf(summary)
    const plugin = installed.get(summary.pluginId)
    if (!plugin || runs < OFTEN_USED_RUNS) continue
    for (const capability of new Set(plugin.capabilities)) {
      const entry = used.get(capability) ?? { runs: 0, topId: plugin.id, topRuns: 0 }
      entry.runs += runs
      if (
        runs > entry.topRuns ||
        (runs === entry.topRuns && compareText(plugin.id, entry.topId) < 0)
      ) {
        entry.topId = plugin.id
        entry.topRuns = runs
      }
      used.set(capability, entry)
    }
  }

  const recommendations: Array<PluginRecommendation & { id: string }> = []
  for (const candidate of input.candidates) {
    if (installed.has(candidate.id)) continue
    let score = 0
    let best: { capability: string; score: number } | null = null
    for (const capability of [...new Set(candidate.capabilities)].sort(compareText)) {
      const entry = used.get(capability)
      if (!entry) continue
      const part = CAPABILITY_WEIGHT * Math.log10(1 + entry.runs)
      score += part
      if (!best || part > best.score) best = { capability, score: part }
    }
    if (!best) continue
    const { topId, topRuns } = used.get(best.capability)!
    recommendations.push({
      key: candidate.key,
      id: candidate.id,
      score,
      capability: best.capability,
      usedPluginId: topId,
      usedRuns: topRuns,
    })
  }

  return recommendations
    .sort((a, b) => b.score - a.score || compareText(a.id, b.id) || compareText(a.key, b.key))
    .map(({ id: _id, ...recommendation }) => recommendation)
}
