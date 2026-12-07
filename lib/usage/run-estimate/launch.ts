/**
 * Estimate one launch (ADR-0232): fill in what a launch surface did not say,
 * then estimate it from the comparable history.
 *
 * A launch surface knows a model and a provider; it rarely knows a harness or
 * a family. Both are derived here the same way the samples were keyed, so a
 * query and the history it is compared with cannot disagree about what
 * "Codex" or "claude-sonnet" means.
 */

import { estimateRun, type RunEstimate, type RunEstimateQuery } from "./estimate"
import { harnessFromProvider, type ExternalPresetResolver } from "./harness"
import { loadRunEstimateContext, type RunEstimateContext } from "./load-samples"
import { modelFamilyOf } from "./model-family"

/**
 * Complete a query: the family from its model, and its harness from its
 * provider when the caller left the harness `undefined`. An explicit `null`
 * harness ("unknown") is kept.
 */
export function prepareQuery(
  query: RunEstimateQuery,
  resolvePreset: ExternalPresetResolver
): RunEstimateQuery {
  const modelFamily = query.modelFamily ?? modelFamilyOf(query.model)
  const harness =
    query.harness !== undefined
      ? query.harness
      : query.providerId
        ? harnessFromProvider(query.providerId, resolvePreset)
        : undefined
  return { ...query, modelFamily, ...(harness !== undefined ? { harness } : {}) }
}

/** Estimate the launch `query` describes. */
export function estimateLaunch(
  query: RunEstimateQuery,
  context: RunEstimateContext,
  now: number
): RunEstimate {
  return estimateRun(context.samples, prepareQuery(query, context.resolvePreset), { now })
}

/** {@link estimateLaunch} against the cached history, for callers outside React. */
export async function estimateLaunchNow(
  query: RunEstimateQuery,
  now: number = Date.now()
): Promise<RunEstimate> {
  return estimateLaunch(query, await loadRunEstimateContext({ now }), now)
}
