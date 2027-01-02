/**
 * Joins that go on with the first branch to arrive (`any`, `race`), and what a
 * race does with the branches it no longer needs. The scheduler and each loop
 * iteration keep one of these.
 *
 * The first branch to reach a race join decides it: from that moment the steps
 * of every other branch are stopped or never start. Waiting for the join itself
 * to run would let a free slot start a losing step first.
 */

import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { losingBranchScope, type ScopeEdge } from "./branch-scope"
import type { EdgeFlow } from "./edge-flow"

export interface FirstArrivalJoinsInput {
  nodeById: ReadonlyMap<string, WorkflowNode>
  /** The connections of this level, without the ones inside a loop on it. */
  edges: ScopeEdge[]
  edgeFlow: EdgeFlow
  completed: ReadonlySet<string>
  skipped: ReadonlySet<string>
  /** Leave the step out for good, and stop it when it is running. */
  drop: (stepId: string, joinId: string) => void
  /** Where the step's result stands among everything the run recorded. */
  completionOrder: (stepId: string) => number | undefined
}

export interface FirstArrivalJoins {
  /** Whether the step is a join that does not wait for all its branches. */
  takesFirst(stepId: string): boolean
  /** The step whose completion led the run into `stepId`, if one has. */
  arrivedAt(stepId: string): string | undefined
  /** Settle the races a step that has just completed wins. */
  decide(winner: string): void
  /**
   * Settle the races an earlier attempt of the run had already decided, before
   * anything starts. The winner is the arrived branch recorded first. What a
   * losing branch recorded after that it did while it was being stopped, so
   * nothing may follow from it either.
   */
  restore(stepIds: readonly string[]): void
}

export function createFirstArrivalJoins(input: FirstArrivalJoinsInput): FirstArrivalJoins {
  const { nodeById, edges, edgeFlow, completed, skipped } = input
  const decided = new Set<string>()

  const policyOf = (stepId: string): "any" | "race" | undefined => {
    const node = nodeById.get(stepId)
    if (node?.type !== "flow.join" || node.data.disabled) return undefined
    const { joinPolicy } = node.data.params as { joinPolicy?: unknown }
    return joinPolicy === "any" || joinPolicy === "race" ? joinPolicy : undefined
  }

  const settle = (
    joinId: string,
    winner: string,
    lost: (stepId: string) => boolean,
    drop: (stepId: string) => void
  ): void => {
    decided.add(joinId)
    const losers = new Set(edgeFlow.incoming(joinId).map((edge) => edge.source))
    losers.delete(winner)
    for (const loser of losers) {
      if (!lost(loser)) continue
      const branch = [...losingBranchScope(edges, joinId, winner, loser)].filter(lost)
      for (const stepId of branch) drop(stepId)
      edgeFlow.leave(branch)
    }
  }

  return {
    takesFirst: (stepId) => policyOf(stepId) !== undefined,
    arrivedAt: (stepId) =>
      edgeFlow.incoming(stepId).find((edge) => completed.has(edge.source) && edgeFlow.isLive(edge))
        ?.source,
    decide(winner) {
      for (const edge of edgeFlow.outgoing(winner)) {
        const joinId = edge.target
        if (policyOf(joinId) !== "race" || !edgeFlow.isLive(edge)) continue
        if (skipped.has(joinId) || decided.has(joinId)) continue
        settle(
          joinId,
          winner,
          (stepId) => !completed.has(stepId),
          (stepId) => input.drop(stepId, joinId)
        )
      }
    },
    restore(stepIds) {
      for (const joinId of stepIds) {
        if (policyOf(joinId) !== "race" || skipped.has(joinId)) continue
        const winner = edgeFlow
          .incoming(joinId)
          .filter((edge) => !skipped.has(edge.source) && edgeFlow.isLive(edge))
          .map((edge) => ({ id: edge.source, order: input.completionOrder(edge.source) }))
          .filter((branch): branch is { id: string; order: number } => branch.order !== undefined)
          .sort((a, b) => a.order - b.order)[0]
        if (!winner) continue
        settle(
          joinId,
          winner.id,
          (stepId) => (input.completionOrder(stepId) ?? Infinity) > winner.order,
          // What did finish is replayed for what reads it, and leads nowhere.
          (stepId) => {
            if (input.completionOrder(stepId) === undefined) input.drop(stepId, joinId)
          }
        )
      }
    },
  }
}
