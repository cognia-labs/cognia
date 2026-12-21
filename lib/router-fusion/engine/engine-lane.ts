/**
 * Router + Fusion on the official engines (ADR-0188 revision, ADR-0268 §11).
 *
 * A Cascade or Panel started from a Claude Code or Codex thread runs its role
 * calls on that thread's engine, through the thread's own account channel, so
 * a subscription with no API key in the renderer can still run them and every
 * member can read the code it is asked about.
 *
 * An engine role is a deployment like any other, named by the lane it runs on
 * rather than the provider behind it:
 *
 *   - `claude-code::<model>` — one Claude Code turn; the model is an Anthropic
 *     model id or one of Claude Code's own aliases (`haiku`, `sonnet`, `opus`);
 *   - `cognia:external-agent:<agentId>::<model>` — one turn of a Codex
 *     configuration, on one of the OpenAI models it serves.
 *
 * The id describes itself, so a run resumed by another worker, a replay and
 * the ledger rows all know which lane a call took. Everything that judges
 * where data may go (restricted grants, provider lists, health) looks at the
 * provider behind the lane (`underlyingProviderOf`): the content reaches
 * Anthropic or OpenAI either way.
 *
 * This module is pure: ids, the alias substitution and the prompt shape. The
 * calls themselves are in `calls/engine-role-executor.ts`.
 */
import type { Message } from "@cognia/router-fusion"

/** A `provider::model` pair, as `chat/fusion-config.ts` names it (kept local: that file imports this one). */
export interface DeploymentRef {
  providerId: string
  modelId: string
}

/** The lane id a Claude Code role deployment carries. */
export const CLAUDE_CODE_LANE_PROVIDER = "claude-code"

/** The external-agent provider id prefix (`lib/ai/agent/external/session/session-models.ts`). */
const EXTERNAL_AGENT_PROVIDER_PREFIX = "cognia:external-agent:"

/**
 * A Codex configuration a Claude Code thread can seat a role on: an alias that
 * names an OpenAI model runs it there, so a Panel can pair Claude with GPT.
 */
export interface CodexPeer {
  agentId: string
  subscription: boolean
}

/**
 * The thread engine a fusion run's roles run on, as its route host knows it.
 * `subscription` is whether the account channel is a plan's quota rather than
 * a metered key: such calls are booked at zero and marked estimated.
 */
export type EngineLane =
  | { kind: "claude-code"; subscription: boolean; codexPeer?: CodexPeer }
  | {
      kind: "codex"
      /** The Codex configuration the thread runs (`ExternalAgentConfig.id`). */
      agentId: string
      /** The model the configuration runs when a role names none of its own. */
      defaultModel: string | null
      subscription: boolean
    }

/**
 * Claude Code's tiers for the role aliases (ADR-0268 R4): `fast` is Haiku,
 * `balanced` Sonnet, `powerful` Opus. Used only when the alias resolved to no
 * Anthropic model the person configured, so their own mapping wins.
 */
export const CLAUDE_CODE_TIER_MODELS: Readonly<Record<string, string>> = Object.freeze({
  fast: "haiku",
  balanced: "sonnet",
  powerful: "opus",
  reasoning: "opus",
  coding: "sonnet",
})

/** The external-agent provider id of a Codex configuration. */
export function codexLaneProvider(agentId: string): string {
  return `${EXTERNAL_AGENT_PROVIDER_PREFIX}${encodeURIComponent(agentId)}`
}

/** `providerId::modelId` split on the first separator, or null. */
export function splitDeploymentId(deploymentId: string): DeploymentRef | null {
  const separator = deploymentId.indexOf("::")
  if (separator <= 0 || separator === deploymentId.length - 2) return null
  return {
    providerId: deploymentId.slice(0, separator),
    modelId: deploymentId.slice(separator + 2),
  }
}

/** Which engine a deployment id runs on, or null for an ordinary provider deployment. */
export function engineOfDeployment(
  deploymentId: string
):
  | { kind: "claude-code"; modelId: string }
  | { kind: "codex"; agentId: string; modelId: string }
  | null {
  const ref = splitDeploymentId(deploymentId)
  if (!ref) return null
  if (ref.providerId === CLAUDE_CODE_LANE_PROVIDER)
    return { kind: "claude-code", modelId: ref.modelId }
  if (ref.providerId.startsWith(EXTERNAL_AGENT_PROVIDER_PREFIX)) {
    try {
      const agentId = decodeURIComponent(
        ref.providerId.slice(EXTERNAL_AGENT_PROVIDER_PREFIX.length)
      )
      return agentId ? { kind: "codex", agentId, modelId: ref.modelId } : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * The provider that receives a deployment's content: Anthropic behind Claude
 * Code, OpenAI behind Codex, the provider itself otherwise. Data policy,
 * restricted grants and provider health are all judged by this id.
 */
export function underlyingProviderOf(providerId: string): string {
  if (providerId === CLAUDE_CODE_LANE_PROVIDER) return "anthropic"
  if (providerId.startsWith(EXTERNAL_AGENT_PROVIDER_PREFIX)) return "openai"
  return providerId
}

/** The provider deployment an engine deployment runs, for capabilities and pricing. */
export function underlyingRefOf(ref: DeploymentRef): DeploymentRef {
  return { providerId: underlyingProviderOf(ref.providerId), modelId: ref.modelId }
}

/** Whether a deployment ref runs on an engine lane. */
export function isEngineRef(ref: DeploymentRef): boolean {
  return engineOfDeployment(`${ref.providerId}::${ref.modelId}`) !== null
}

/** The engine deployment that runs `ref` on `lane`, or null when no engine there serves it. */
function engineTwinOf(lane: EngineLane, ref: DeploymentRef): DeploymentRef | null {
  if (lane.kind === "codex") {
    return ref.providerId === "openai"
      ? { providerId: codexLaneProvider(lane.agentId), modelId: ref.modelId }
      : null
  }
  if (ref.providerId === "anthropic") {
    return { providerId: CLAUDE_CODE_LANE_PROVIDER, modelId: ref.modelId }
  }
  return ref.providerId === "openai" && lane.codexPeer
    ? { providerId: codexLaneProvider(lane.codexPeer.agentId), modelId: ref.modelId }
    : null
}

/**
 * The deployments an alias offers on an engine lane, best first.
 *
 * Every model the alias resolved to that an engine here serves gets an engine
 * twin, in the routing engine's order: Anthropic models on Claude Code, OpenAI
 * models on Codex (the thread's configuration, or the Codex peer of a Claude
 * Code thread). The provider deployments follow as fallbacks, so a person with
 * API keys keeps them. With no such model, Claude Code falls back to its own
 * tier for the alias and Codex to its configuration's model.
 */
export function engineAliasRefs(
  lane: EngineLane,
  alias: string,
  refs: readonly DeploymentRef[]
): DeploymentRef[] {
  const twins = refs.flatMap((ref) => engineTwinOf(lane, ref) ?? [])
  if (twins.length === 0) {
    const fallback =
      lane.kind === "claude-code"
        ? CLAUDE_CODE_TIER_MODELS[alias] && {
            providerId: CLAUDE_CODE_LANE_PROVIDER,
            modelId: CLAUDE_CODE_TIER_MODELS[alias],
          }
        : lane.defaultModel && {
            providerId: codexLaneProvider(lane.agentId),
            modelId: lane.defaultModel,
          }
    if (fallback) twins.push(fallback)
  }
  const seen = new Set<string>()
  return [...twins, ...refs].filter((ref) => {
    const key = `${ref.providerId}::${ref.modelId}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * How an engine deployment on `lane` is billed: Claude Code on the thread's
 * Anthropic account, Codex on its configuration's sign-in (the thread's own,
 * or a Claude Code thread's peer).
 */
export function engineBillingOf(
  lane: EngineLane,
  ref: DeploymentRef
): { lane: "claude-agent-sdk" | "codex"; subscription: boolean } {
  if (ref.providerId === CLAUDE_CODE_LANE_PROVIDER) {
    return {
      lane: "claude-agent-sdk",
      subscription: lane.kind === "claude-code" && lane.subscription,
    }
  }
  const subscription =
    lane.kind === "codex" ? lane.subscription : (lane.codexPeer?.subscription ?? false)
  return { lane: "codex", subscription }
}

/**
 * One role call as one engine turn: the role's system messages become the
 * turn's system prompt, the rest its prompt. A call with a single user message
 * (every first attempt) sends it as is; a repair or a tool round, which carries
 * the earlier exchange, sends it as a labelled transcript, because an engine
 * turn takes one prompt, not a message list.
 */
export function engineTurnPrompt(messages: readonly Message[]): {
  systemPrompt: string
  prompt: string
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content.trim())
    .filter(Boolean)
  const rest = messages.filter((message) => message.role !== "system")
  const prompt =
    rest.length === 1 && rest[0]!.role === "user"
      ? rest[0]!.content
      : rest
          .map((message) => `<${message.role}>\n${message.content}\n</${message.role}>`)
          .join("\n\n")
  return { systemPrompt: system.join("\n\n"), prompt }
}
