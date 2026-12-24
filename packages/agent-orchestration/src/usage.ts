/**
 * Run-level resource accounting (ADR-0217): a run's usage is the fold of its
 * children's and its lead's own turns, recomputed from them so it never drifts.
 */

import type { AgentTeamChildRun, AgentTeamResourceUsage, AgentTeamRunRecord } from "./records"
import type { TeamRunStore } from "./store"

export const EMPTY_RESOURCE_USAGE: Readonly<AgentTeamResourceUsage> = Object.freeze({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  wallTimeMs: 0,
  toolTimeMs: 0,
  attempts: 0,
  failures: 0,
})

/** A count that is only worth carrying when something was missing. */
function missing(total: number | undefined, child: number | undefined) {
  const sum = (total ?? 0) + (child ?? 0)
  return sum > 0 ? sum : undefined
}

/**
 * Sum the children's usage. Children run concurrently, so wall time is the
 * longest child's, not the sum; cost appears only when some child reported it.
 * The unmetered and unpriced turn counts travel with the sums, so a total
 * that leaves a turn out says it is a floor.
 */
export function sumChildUsage(
  children: readonly Pick<AgentTeamChildRun, "resourceUsage">[]
): AgentTeamResourceUsage {
  return children.reduce<AgentTeamResourceUsage>(
    (total, { resourceUsage: child }) => {
      const unmeteredTurns = missing(total.unmeteredTurns, child.unmeteredTurns)
      const unpricedTurns = missing(total.unpricedTurns, child.unpricedTurns)
      return {
        promptTokens: total.promptTokens + child.promptTokens,
        completionTokens: total.completionTokens + child.completionTokens,
        totalTokens: total.totalTokens + child.totalTokens,
        ...(total.costUsd !== undefined || child.costUsd !== undefined
          ? { costUsd: (total.costUsd ?? 0) + (child.costUsd ?? 0) }
          : {}),
        ...(unmeteredTurns ? { unmeteredTurns } : {}),
        ...(unpricedTurns ? { unpricedTurns } : {}),
        wallTimeMs: Math.max(total.wallTimeMs, child.wallTimeMs),
        toolTimeMs: total.toolTimeMs + child.toolTimeMs,
        attempts: total.attempts + child.attempts,
        failures: total.failures + child.failures,
      }
    },
    { ...EMPTY_RESOURCE_USAGE }
  )
}

/** What one turn used, as far as anyone measured it. */
export interface TurnSpend {
  /** Absent when the turn reported no tokens at all. */
  tokens?: { promptTokens: number; completionTokens: number; totalTokens: number }
  /** The tokens are a lower bound: some call reported none. */
  incomplete?: boolean
  /** Absent when the cost could not be established. */
  costUsd?: number
}

/** `usage` with one more turn on it. What nobody reported is counted as missing, never as zero. */
export function addTurnSpend(
  usage: AgentTeamResourceUsage,
  spend: TurnSpend
): AgentTeamResourceUsage {
  const { tokens, costUsd } = spend
  const unmeteredTurns = (usage.unmeteredTurns ?? 0) + (!tokens || spend.incomplete ? 1 : 0)
  const unpricedTurns = (usage.unpricedTurns ?? 0) + (costUsd === undefined ? 1 : 0)
  return {
    ...usage,
    promptTokens: usage.promptTokens + (tokens?.promptTokens ?? 0),
    completionTokens: usage.completionTokens + (tokens?.completionTokens ?? 0),
    totalTokens: usage.totalTokens + (tokens?.totalTokens ?? 0),
    ...(costUsd !== undefined ? { costUsd: (usage.costUsd ?? 0) + costUsd } : {}),
    ...(unmeteredTurns ? { unmeteredTurns } : {}),
    ...(unpricedTurns ? { unpricedTurns } : {}),
  }
}

/** A run's whole usage: its children's and its lead's. */
export function sumRunUsage(
  run: Pick<AgentTeamRunRecord, "leadUsage"> | undefined,
  children: readonly Pick<AgentTeamChildRun, "resourceUsage">[]
): AgentTeamResourceUsage {
  return sumChildUsage(run?.leadUsage ? [...children, { resourceUsage: run.leadUsage }] : children)
}

/** Put one turn of the lead on the run's account. A run nobody stored has none. */
export function recordLeadSpend<TConstraints>(
  store: TeamRunStore<TConstraints>,
  runId: string,
  spend: TurnSpend,
  updatedAt: number
): Promise<AgentTeamResourceUsage | undefined> {
  return store.atomically(async (tx) => {
    const run = await tx.getRun(runId)
    if (!run) return undefined
    const leadUsage = addTurnSpend(run.leadUsage ?? EMPTY_RESOURCE_USAGE, spend)
    const resourceUsage = sumRunUsage({ leadUsage }, await tx.listChildren(runId))
    await tx.updateRun(runId, { leadUsage, resourceUsage, updatedAt })
    return resourceUsage
  })
}

/** Recompute and store a run's usage in one atomic unit. */
export function recordRunUsage<TConstraints>(
  store: TeamRunStore<TConstraints>,
  runId: string,
  updatedAt: number
): Promise<AgentTeamResourceUsage> {
  return store.atomically(async (tx) => {
    const [run, children] = [await tx.getRun(runId), await tx.listChildren(runId)]
    const resourceUsage = sumRunUsage(run, children)
    await tx.updateRun(runId, { resourceUsage, updatedAt })
    return resourceUsage
  })
}
