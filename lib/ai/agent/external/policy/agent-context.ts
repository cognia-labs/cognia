import type { ExternalAgentExecutionOptions } from "@cognia/agent-contracts"

/**
 * What a caller puts in a turn's `context.custom` for this Host alone: which
 * conversation, device and run it serves, the session it goes on with, and the
 * environment it runs in.
 */
const HOST_FIELDS: ReadonlySet<string> = new Set([
  "callerDeviceId",
  "chatSessionId",
  "deliveryOriginRunRef",
  "layeredEnv",
  "sandboxPolicyOverride",
  "sandboxToolHostLeaseIds",
  "sessionId",
])

/**
 * The turn's context as an adapter gets it. Adapters write it into the agent's
 * instructions, so the Host's own fields would reach the model, environment
 * values among them, and a field that names the run would change the
 * instructions with every turn.
 */
export function agentContext(
  context: ExternalAgentExecutionOptions["context"]
): ExternalAgentExecutionOptions["context"] {
  if (!context?.custom) return context
  const { custom, ...rest } = context
  // A cleared field counts as absent: adapters compare one turn's context with the last.
  const told = Object.fromEntries(
    Object.entries(custom).filter(([key, value]) => value !== undefined && !HOST_FIELDS.has(key))
  )
  return Object.keys(told).length > 0 ? { ...rest, custom: told } : rest
}
