import type { HookInput, HookDeps, AgentIdentity } from "./kernel/types.ts"

// The matcher itself (`matcherMatches`, `agentsMatch`) is @cognia/hooks-kernel's;
// what stays here is the part only the sidecar knows: the SDK's identity fields.

/**
 * Resolve the agent identity for one hook fire.
 *
 * cognia does not launch the SDK with `--agent`, so the SDK only fills
 * `agent_id` / `agent_type` INSIDE a Task-dispatched subagent — every other
 * turn (a teammate, a plan step, a connector auto-reply) is indistinguishable
 * from a plain chat turn as far as the SDK is concerned. So the session's own
 * identity is injected host-side via `deps`, and the SDK's subagent identity
 * layers on top when present: a Task subagent spawned inside a teammate turn is
 * a subagent, not a teammate.
 */
export function resolveAgentIdentity(
  input: HookInput | undefined,
  deps: HookDeps = {}
): AgentIdentity {
  const sdkAgentId = typeof input?.agent_id === "string" ? input.agent_id : undefined
  const sdkAgentType = typeof input?.agent_type === "string" ? input.agent_type : undefined
  const kind = sdkAgentId ? "subagent" : deps.agentKind
  const agentRef = sdkAgentType ?? sdkAgentId ?? deps.agentRef
  return {
    ...(kind ? { agent_kind: kind } : {}),
    ...(agentRef ? { agent_ref: agentRef } : {}),
  }
}
