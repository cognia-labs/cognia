/**
 * Shared helper for applying an agent mode switch to a session update payload.
 *
 * Both the welcome surface and the in-chat header must produce identical session
 * state when the user selects the same mode.  Centralising the logic here
 * prevents the two entry points from drifting again.
 */
import type { AgentModeConfig } from "@cognia/plugin-contract/types/agent/agent-mode"

export interface AgentModeSessionFields {
  agentModeId: string
  model?: string
  /** The provider `model` was picked under. Absent for Auto, an alias and older modes. */
  provider?: string
  temperature?: number
  maxTokens?: number
}

/** The overrides a custom mode adds to the public mode shape. */
interface ModeOverrides {
  modelOverride?: string
  providerOverride?: string
  temperatureOverride?: number
  maxTokensOverride?: number
}

/**
 * Build the session-update fields for an agent mode switch.
 * Handles both built-in modes (no overrides) and custom modes
 * (which may carry a model with its provider, a temperature and an output limit).
 */
export function buildAgentModeSessionUpdate(agentMode: AgentModeConfig): AgentModeSessionFields {
  // The mode's prompt is not a session field: the send path reads it off the
  // turn's preset and resolves a built-in one through the Prompt Center.
  const update: AgentModeSessionFields = { agentModeId: agentMode.id }

  const { modelOverride, providerOverride, temperatureOverride, maxTokensOverride } =
    agentMode as ModeOverrides
  if (modelOverride) {
    update.model = modelOverride
    if (providerOverride) update.provider = providerOverride
  }
  if (temperatureOverride !== undefined) update.temperature = temperatureOverride
  if (maxTokensOverride !== undefined) update.maxTokens = maxTokensOverride

  return update
}
