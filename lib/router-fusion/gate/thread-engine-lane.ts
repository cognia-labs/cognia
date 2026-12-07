/**
 * Which engine a thread's Cascade or Panel roles run on (ADR-0268 R4).
 *
 * A Claude Code thread runs its roles on Claude Code; a thread on a Codex
 * configuration runs them on that configuration (local or app-server, never a
 * paired Host's, whose process this window does not drive). Every other lane
 * — Cognia's own loop, another external agent — has no engine lane, and its
 * roles are provider deployments called with the person's keys, as before.
 *
 * Whether the account channel is a plan's quota is the route host's question
 * (`subscriptionCapable`), so this answers only the lane and its model. It sits
 * in the gate because the send path asks it before Router + Fusion loads: a
 * thread on any other external agent keeps the gate off, as it always has.
 */
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"

import { isCodexAppServerProtocol } from "@/lib/ai/agent/external/protocol-options"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

/** The lane a route host turns into an `EngineLane` with its billing. */
export type ThreadEngineLane =
  | {
      kind: "claude-code"
      /** An enabled Codex configuration an alias naming an OpenAI model runs on. */
      codexPeerAgentId?: string
    }
  | { kind: "codex"; agentId: string; defaultModel: string | null }

export interface ThreadEngineLaneInput {
  /** The thread's builtin engine; absent on an external lane. */
  engine?: string
  /** The external agent the thread runs, when it runs one. */
  externalAgentId?: string
  /** The model the thread runs, when it names one. */
  model?: string | null
}

/**
 * Where a thread's Cascade or Panel roles run: provider deployments on
 * Cognia's loop, the engine itself on Claude Code or a Codex configuration.
 * Null wherever the send path ignores the mode (another external agent, a
 * paired Host's configuration), so the composer offers it nowhere else.
 */
export type FusionRoleLane = "providers" | "claude-code" | "codex"

export function fusionRoleLaneOf(
  runtime: AgentRuntimeRef,
  externalProtocol: string | undefined
): FusionRoleLane | null {
  if (runtime.kind === "builtin") {
    return runtime.engine === "claude-agent-sdk" ? "claude-code" : "providers"
  }
  return runtime.kind === "external" && isCodexAppServerProtocol(externalProtocol) ? "codex" : null
}

/**
 * The Codex configuration a Claude Code thread's roles can run on: the first
 * enabled one, in the order the person listed them.
 */
export function codexPeerOf(
  agents: Readonly<Record<string, { id: string; enabled?: boolean; protocol?: string }>>
): string | undefined {
  return Object.values(agents).find(
    (agent) => agent.enabled !== false && isCodexAppServerProtocol(agent.protocol)
  )?.id
}

export function threadEngineLane(input: ThreadEngineLaneInput): ThreadEngineLane | undefined {
  if (input.externalAgentId) {
    const agent = useExternalAgentStore.getState().agents[input.externalAgentId]
    const lane = fusionRoleLaneOf(
      { kind: "external", agentId: input.externalAgentId },
      agent?.protocol
    )
    if (lane !== "codex") return undefined
    const model = input.model?.trim()
    return { kind: "codex", agentId: input.externalAgentId, defaultModel: model ? model : null }
  }
  if (input.engine !== "claude-agent-sdk") return undefined
  const peer = codexPeerOf(useExternalAgentStore.getState().agents)
  return { kind: "claude-code", ...(peer ? { codexPeerAgentId: peer } : {}) }
}
