/** What an activation's per-plugin results add up to, when recorded and later. */

import type {
  CogsetAppliedState,
  CogsetPluginOutcome,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

/** What counts against the cogset: an optional member's problem does not. */
function unmet(outcomes: readonly CogsetPluginOutcome[]): CogsetPluginOutcome[] {
  return outcomes.filter((outcome) => !outcome.ok && !outcome.optional)
}

export function recordedStatus(
  outcomes: readonly CogsetPluginOutcome[]
): CogsetAppliedState["status"] {
  return unmet(outcomes).length > 0 ? "partial" : "applied"
}

export interface CogsetCurrentResult {
  /** `waiting`: everything is on, and some of it waits for a service. */
  status: CogsetAppliedState["status"] | "waiting"
  outcomes: CogsetPluginOutcome[]
}

/**
 * A recorded result as it stands now. A plugin that waited for a service
 * starts by itself when the service arrives, without another activation, so
 * its entry counts only while the plugin still waits.
 */
export function currentResult(
  applied: Pick<CogsetAppliedState, "status" | "outcomes">,
  isWaiting: (pluginId: string) => boolean
): CogsetCurrentResult {
  const waits = (outcome: CogsetPluginOutcome) => outcome.reason === "waiting-for-service"
  if (!applied.outcomes.some(waits)) return applied
  const outcomes = applied.outcomes.filter(
    (outcome) => !waits(outcome) || isWaiting(outcome.pluginId)
  )
  const left = unmet(outcomes)
  return {
    status: left.length > 0 && left.every(waits) ? "waiting" : recordedStatus(outcomes),
    outcomes,
  }
}
