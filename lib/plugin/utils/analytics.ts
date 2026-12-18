/**
 * Plugin recommendations from what the person actually uses.
 *
 * Usage comes from plugin telemetry (`lib/plugin/telemetry/`): every tool,
 * command and `ctx.*` call a plugin handled in the window. A plugin's calls
 * count toward every capability it declares, so heavy use of, say, media
 * plugins makes other `media` plugins rank higher. Scores grow with the
 * logarithm of usage so one chatty plugin does not drown everything else, and
 * a task context adds weight for candidates whose description shares words
 * with it.
 *
 * This replaced a localStorage analytics store that recorded events nobody
 * ever read; its insights and health checks had no caller and went with it.
 * Recommendations carry a basis and its parameters, not prose: the surface
 * that shows one words it in the person's language.
 */

import type { PluginTelemetryRange, PluginUsageSummary } from "../telemetry/query"

export interface PluginRecommendationCandidate {
  id: string
  capabilities: readonly string[]
  description?: string
}

export interface InstalledPluginCapabilities {
  id: string
  capabilities: readonly string[]
}

export type PluginRecommendationBasis = "capability_match" | "task_context"

export interface PluginRecommendation {
  pluginId: string
  score: number
  /** What contributed most of the score. */
  basedOn: PluginRecommendationBasis
  /** The used capability that contributed most (when any did). */
  capability?: string
  /** Distinct words the description shares with the task context (when more than two). */
  contextMatches?: number
}

export interface PluginRecommendationInput {
  /** Per-plugin usage over the window (`listPluginUsageSummaries`). */
  usage: readonly PluginUsageSummary[]
  /** Installed plugins and the capabilities they declare. */
  installed: readonly InstalledPluginCapabilities[]
  /** Plugins already enabled; never recommended. */
  enabledPlugins: readonly string[]
  availablePlugins: readonly PluginRecommendationCandidate[]
  /** What the person is working on, for description matching. */
  recentContext?: string
  /** Most recommendations returned (default 5). */
  limit?: number
}

/** Minimum distinct shared words before a context match counts. */
const CONTEXT_MATCH_THRESHOLD = 3
const CONTEXT_WORD_WEIGHT = 5
const CAPABILITY_WEIGHT = 10

function contextWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= 3)
  )
}

class PluginLearningEngine {
  generateRecommendations(input: PluginRecommendationInput): PluginRecommendation[] {
    const capabilitiesById = new Map(input.installed.map((plugin) => [plugin.id, plugin]))
    const capabilityUsage = new Map<string, number>()
    for (const summary of input.usage) {
      if (summary.calls <= 0) continue
      const plugin = capabilitiesById.get(summary.pluginId)
      if (!plugin) continue
      for (const capability of new Set(plugin.capabilities)) {
        capabilityUsage.set(capability, (capabilityUsage.get(capability) ?? 0) + summary.calls)
      }
    }

    const enabled = new Set(input.enabledPlugins)
    const context = input.recentContext ? contextWords(input.recentContext) : null
    const recommendations: PluginRecommendation[] = []
    for (const candidate of input.availablePlugins) {
      if (enabled.has(candidate.id)) continue

      let capabilityScore = 0
      let bestCapability: string | undefined
      let bestCapabilityScore = 0
      for (const capability of new Set(candidate.capabilities)) {
        const used = capabilityUsage.get(capability) ?? 0
        if (used <= 0) continue
        const score = CAPABILITY_WEIGHT * Math.log10(1 + used)
        capabilityScore += score
        if (score > bestCapabilityScore) {
          bestCapabilityScore = score
          bestCapability = capability
        }
      }

      let contextScore = 0
      let contextMatches = 0
      if (context && candidate.description) {
        for (const word of contextWords(candidate.description)) {
          if (context.has(word)) contextMatches += 1
        }
        if (contextMatches >= CONTEXT_MATCH_THRESHOLD) {
          contextScore = contextMatches * CONTEXT_WORD_WEIGHT
        }
      }

      const score = capabilityScore + contextScore
      if (score <= 0) continue
      recommendations.push({
        pluginId: candidate.id,
        score,
        basedOn: contextScore > capabilityScore ? "task_context" : "capability_match",
        ...(bestCapability ? { capability: bestCapability } : {}),
        ...(contextScore > 0 ? { contextMatches } : {}),
      })
    }

    recommendations.sort((a, b) => b.score - a.score || a.pluginId.localeCompare(b.pluginId))
    return recommendations.slice(0, input.limit ?? 5)
  }
}

export const pluginLearningEngine = new PluginLearningEngine()

/**
 * Recommendations from this account's telemetry and installed plugins.
 * `range` is the usage window (default 30 days).
 */
export async function getPluginRecommendations(input: {
  enabledPlugins: readonly string[]
  availablePlugins: readonly PluginRecommendationCandidate[]
  recentContext?: string
  range?: PluginTelemetryRange
  limit?: number
}): Promise<PluginRecommendation[]> {
  const [{ listPluginUsageSummaries }, { listPlugins }] = await Promise.all([
    import("../telemetry/query"),
    import("@/lib/db/plugins"),
  ])
  const [usage, rows] = await Promise.all([
    listPluginUsageSummaries(input.range ?? "30d"),
    listPlugins(),
  ])
  return pluginLearningEngine.generateRecommendations({
    usage,
    installed: rows.map((row) => ({ id: row.id, capabilities: row.capabilities ?? [] })),
    enabledPlugins: input.enabledPlugins,
    availablePlugins: input.availablePlugins,
    recentContext: input.recentContext,
    limit: input.limit,
  })
}
