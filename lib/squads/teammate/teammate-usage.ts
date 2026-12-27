/**
 * A teammate turn's measured usage and who owns its money, normalised across
 * every channel `dispatchTeammate` can take.
 *
 * Each channel reports usage in its own shape:
 *
 *  - the sidecar capture returns `UsageInfo` (`inputTokens`,
 *    `cacheReadInputTokens`, `totalCostUsd`, `incomplete`);
 *  - the text executor returns `ExecuteAgentUsage` (`inputTokens`,
 *    `cacheReadTokens`, `costUsd`);
 *  - an external agent returns `ExternalAgentTokenUsage` (`promptTokens`,
 *    `promptTokensIncludeCache`, `providerCost`);
 *  - a remote worker returns `AgentRunUsage` (`inputTokens`, `costUsd`);
 *  - a member Router + Fusion run returns `{ promptTokens, completionTokens,
 *    totalTokens }`.
 *
 * The dispatch used to accept only the last shape, so the two rails that run
 * almost every built-in teammate — and every remote one — dropped the whole
 * turn's usage: no budget draw, no durable figure, no Usage-tab row and no
 * span usage. {@link normalizeTeammateUsage} reads them all, and is the one
 * validator for usage that crosses a process boundary (a remote worker's
 * result is untyped JSON).
 *
 * The money is a separate question from the tokens. A built-in turn is priced
 * against the model that actually served it — never the configured one, which
 * a routing fallback can replace. An external agent's turn is never priced
 * here: on a Cognia model the gateway books every request it served, and on
 * the agent's own account Cognia paid nothing. A member fusion run is booked
 * by the Router + Fusion ledger. {@link teammateTurnCost} and
 * {@link teammateUsageRow} encode those three postures so no caller re-derives
 * them, and an amount that cannot be established stays unknown rather than
 * becoming a known zero.
 */

import { costFromTokensUsd } from "@/lib/usage/pricing"
import { ledgerPricingResolver } from "@/lib/usage/usage-ledger"
import type { SurfaceUsageInput, UsageCostSource } from "@/lib/db/session-usage"
import type { SpanUsage } from "@cognia/plugin-contract/types/agent-trace/span"

/** One teammate turn's tokens, in the orchestration vocabulary. */
export interface TeammateTokenUsage {
  /** Uncached prompt tokens. */
  promptTokens: number
  completionTokens: number
  /** `promptTokens + completionTokens`, or the channel's larger reported total. */
  totalTokens: number
  /** Prompt-cache reads, when the channel reported them. */
  cacheReadTokens?: number
  /** Prompt-cache writes, when the channel reported them. */
  cacheWriteTokens?: number
  /** Reasoning tokens, when reported (a subset of `completionTokens`). */
  reasoningTokens?: number
  /**
   * USD the runtime itself reported for the turn. Only a positive figure from a
   * built-in rail is carried (a zero there cannot be told from "not priced");
   * an external agent's figure is carried as reported when its unit is USD.
   */
  reportedCostUsd?: number
  /** One or more calls omitted usage, so the counts are lower bounds. */
  incomplete?: boolean
}

/** The provider and model that served a turn, as the channel observed it. */
export interface TeammateServedBy {
  providerId?: string
  modelId?: string
}

/**
 * Who owns a turn's money.
 *
 * - `priced`: a built-in rail (sidecar, text, remote worker). The turn is
 *   priced against `servedBy`, or left unknown when nothing named the model.
 * - `external`: an external CLI agent. `cognia` means it ran on a Cognia model
 *   through the gateway, which books its own rows; `agent` means it ran on the
 *   agent's own account, so only the agent's USD figure is a cost.
 * - `ledger`: a member Router + Fusion run, already booked by its ledger.
 */
export type TeammateTurnBilling =
  | { kind: "priced"; servedBy?: TeammateServedBy }
  | {
      kind: "external"
      payer: "cognia" | "agent"
      /** The gateway task's frozen Cognia binding, for a `cognia` payer. */
      binding?: TeammateServedBy
    }
  | { kind: "ledger"; costUsd?: number }

/** What one channel returns for a teammate turn. */
export interface TeammateTurnOutcome {
  text: string
  usage?: TeammateTokenUsage
  billing: TeammateTurnBilling
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

const firstCount = (record: Record<string, unknown>, ...keys: string[]): number | undefined => {
  for (const key of keys) {
    const value = count(record[key])
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * Read any channel's usage block into {@link TeammateTokenUsage}. Returns
 * `undefined` when the value reports no token count at all — a missing figure
 * is not a zero, and a block with neither prompt nor completion tokens is not
 * usage. With `costAuthority` false the runtime's figure prices another
 * provider's model and is dropped (`turnCostAuthority`).
 */
export function normalizeTeammateUsage(
  value: unknown,
  costAuthority?: boolean
): TeammateTokenUsage | undefined {
  if (!value || typeof value !== "object") return undefined
  const raw = value as Record<string, unknown>

  const orchestration =
    count(raw.promptTokens) !== undefined || count(raw.completionTokens) !== undefined
  const cacheReadTokens = firstCount(raw, "cacheReadTokens", "cacheReadInputTokens")
  const cacheWriteTokens = firstCount(
    raw,
    "cacheWriteTokens",
    "cacheCreationTokens",
    "cacheCreationInputTokens"
  )
  // A turn served entirely from the prompt cache still reports usage: a
  // cache-only block is usage, not an absence of it.
  const reported =
    orchestration ||
    count(raw.inputTokens) !== undefined ||
    count(raw.outputTokens) !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined
  if (!reported) return undefined
  let promptTokens = orchestration ? (count(raw.promptTokens) ?? 0) : (count(raw.inputTokens) ?? 0)
  const completionTokens = orchestration
    ? (count(raw.completionTokens) ?? 0)
    : (count(raw.outputTokens) ?? 0)
  // An external agent may report an aggregate prompt that already holds the
  // cache tiers; the other channels report them apart. Keep one meaning.
  const aggregatePrompt = raw.promptTokensIncludeCache === true
  if (aggregatePrompt) {
    promptTokens = Math.max(0, promptTokens - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0))
  }
  const summed = promptTokens + completionTokens
  const reportedTotal = aggregatePrompt ? undefined : count(raw.totalTokens)
  const totalTokens = reportedTotal !== undefined && reportedTotal > summed ? reportedTotal : summed

  const reasoningTokens = count(raw.reasoningTokens)
  const providerCost = raw.providerCost as { amount?: unknown; currency?: unknown } | undefined
  const reportedCostUsd =
    providerCost && typeof providerCost === "object"
      ? providerCost.currency === "USD"
        ? count(providerCost.amount)
        : undefined
      : costAuthority === false
        ? undefined
        : (positive(raw.costUsd) ?? positive(raw.totalCostUsd))

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
    ...(raw.incomplete === true ? { incomplete: true } : {}),
  }
}

function positive(value: unknown): number | undefined {
  const n = count(value)
  return n !== undefined && n > 0 ? n : undefined
}

/** The token footprint of a turn, in the pricing module's vocabulary. */
function costTokens(usage: TeammateTokenUsage) {
  return {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadInputTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined
      ? { cacheCreationInputTokens: usage.cacheWriteTokens }
      : {}),
  }
}

/** A turn's money, as far as it can be established. */
export interface TeammateTurnCost {
  costUsd: number
  /** `false` when `costUsd` is a lower bound or nothing priced the turn. */
  known: boolean
  source: UsageCostSource
}

/**
 * The cost of a teammate turn, or `undefined` when this dispatch is not the
 * one that can say (a gateway turn, priced by the gateway's own rows) or the
 * turn reported nothing.
 */
export function teammateTurnCost(
  outcome: Omit<TeammateTurnOutcome, "text">
): TeammateTurnCost | undefined {
  const { usage, billing } = outcome
  if (billing.kind === "ledger") {
    return billing.costUsd !== undefined
      ? { costUsd: billing.costUsd, known: true, source: "ledger" }
      : undefined
  }
  if (!usage) return undefined
  if (billing.kind === "external") {
    if (billing.payer === "cognia") return undefined
    return usage.reportedCostUsd !== undefined
      ? { costUsd: usage.reportedCostUsd, known: true, source: "sdk" }
      : { costUsd: 0, known: false, source: "unknown" }
  }
  if (usage.reportedCostUsd !== undefined) {
    return {
      costUsd: usage.reportedCostUsd,
      known: !usage.incomplete,
      source: usage.incomplete ? "unknown" : "sdk",
    }
  }
  const modelId = billing.servedBy?.modelId
  if (!modelId) return { costUsd: 0, known: false, source: "unknown" }
  const pricing = ledgerPricingResolver()(billing.servedBy?.providerId, modelId)
  const known = pricing !== null && !usage.incomplete
  return {
    costUsd: costFromTokensUsd(costTokens(usage), pricing),
    known,
    source: known ? "derived" : "unknown",
  }
}

/**
 * The Usage-tab row a teammate turn books, or `null` when another writer owns
 * it: the gateway for a Cognia-model external turn, the Router + Fusion ledger
 * for a fusion turn. Every other row is provider-reported tokens; an external
 * agent's own-account spend is marked `imported` (paid elsewhere, never in a
 * Cognia budget), exactly as the chat lane books it.
 */
export function teammateUsageRow(
  outcome: Omit<TeammateTurnOutcome, "text">
): SurfaceUsageInput | null {
  const { usage, billing } = outcome
  if (!usage || billing.kind === "ledger") return null
  if (billing.kind === "external" && billing.payer === "cognia") return null
  const tokens: SurfaceUsageInput = {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined
      ? { cacheCreationTokens: usage.cacheWriteTokens }
      : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    usageBasis: "provider-reported",
  }
  if (billing.kind === "external") {
    const cost = teammateTurnCost(outcome)
    return {
      ...tokens,
      costUsd: cost?.costUsd ?? 0,
      costKnown: cost?.known ?? false,
      costSource: cost?.source ?? "unknown",
      imported: true,
    }
  }
  const served = billing.servedBy
  const identity = {
    ...(served?.modelId ? { model: served.modelId } : {}),
    ...(served?.providerId ? { providerId: served.providerId } : {}),
  }
  // A positive reported figure is the runtime's own arithmetic. A complete
  // turn on a named model is left unfrozen for the ledger to price at write
  // time (`freezeUsageCost`); everything else is frozen here so a lower bound
  // or an unpriceable turn never reads as a known amount.
  if (usage.reportedCostUsd === undefined && served?.modelId && !usage.incomplete) {
    return { ...tokens, ...identity }
  }
  const cost = teammateTurnCost(outcome)
  return {
    ...tokens,
    ...identity,
    costUsd: cost?.costUsd ?? 0,
    costKnown: cost?.known ?? false,
    costSource: cost?.source ?? "unknown",
  }
}

/** The span usage of a turn: every reported tier, a missing cache tier as 0. */
export function teammateSpanUsage(usage: TeammateTokenUsage): SpanUsage {
  return {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheCreationTokens: usage.cacheWriteTokens ?? 0,
  }
}

/** The model a turn's span reports as having answered, when one is known. */
export function teammateResponseModel(billing: TeammateTurnBilling): string | undefined {
  if (billing.kind === "priced") return billing.servedBy?.modelId
  if (billing.kind === "external") return billing.binding?.modelId
  return undefined
}
