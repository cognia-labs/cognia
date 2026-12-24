import type { AgentTeamConfig } from "@cognia/plugin-contract/types/agent/agent-team"

import { resolveEffectiveSquadBudget } from "../gates/budget-guard"

/**
 * Whether a Squad's members decide who does what (ADR-0278).
 *
 * Members who may add work need a limit on what they spend, so the mode takes
 * effect only with a token budget. Without one the Squad runs coordinated and
 * its settings say so.
 */
export function isAutonomousSquad(config: Partial<AgentTeamConfig> | undefined): boolean {
  return config?.executionMode === "autonomous" && resolveEffectiveSquadBudget(config).limit > 0
}
