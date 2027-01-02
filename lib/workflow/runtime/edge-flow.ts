/**
 * Which connections of a graph a run still follows, and which steps nothing
 * reaches any more. The scheduler and each loop iteration keep one.
 *
 * A step is skipped once every connection into it is dead: its source was
 * skipped, or completed without following it. Connections are judged, not
 * source steps, because a decision that completed still has routes it did not
 * take. That is what lets a branch rejoin the path it left.
 */

import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import type { StepRouting } from "./idempotency"
import { completionFollowsEdge } from "./node-failure"
import type { WorkflowGraphIndex } from "./topo-sort"

export interface EdgeFlow {
  incoming(stepId: string): readonly WorkflowEdge[]
  outgoing(stepId: string): readonly WorkflowEdge[]
  /** Whether the edge can still bring the run to its target. */
  isLive(edge: WorkflowEdge): boolean
  /** Whether the edge's source settled without the run following it. */
  isAbandoned(edge: WorkflowEdge): boolean
  /**
   * Leave the routes a completed step does not follow, and skip every step
   * that makes unreachable. Call it before awaiting anything once the step
   * counts as completed, or a step may start on a route that was not taken.
   * `kept` names a step that runs whatever led to it.
   */
  complete(node: WorkflowNode, routing: StepRouting, kept?: string): void
  /** Leave every route out of steps the caller has just skipped. */
  leave(stepIds: readonly string[]): void
}

export function createEdgeFlow(
  graph: WorkflowGraphIndex,
  skipped: ReadonlySet<string>,
  /** Adds the step to `skipped`; false when it already settled. */
  skip: (stepId: string) => boolean,
  /** Skipped steps an earlier result stands in for: they lead on as if they had run. */
  reused: ReadonlySet<string> = new Set()
): EdgeFlow {
  const abandoned = new Set<WorkflowEdge>()

  const incoming = (stepId: string) => graph.incomingEdgesByNode.get(stepId) ?? []
  const outgoing = (stepId: string) => graph.outgoingEdgesByNode.get(stepId) ?? []
  const isAbandoned = (edge: WorkflowEdge) => abandoned.has(edge)
  const isLive = (edge: WorkflowEdge) =>
    !abandoned.has(edge) && (!skipped.has(edge.source) || reused.has(edge.source))

  function abandon(untaken: readonly WorkflowEdge[]): void {
    const pending = [...untaken]
    while (pending.length > 0) {
      const edge = pending.pop()!
      abandoned.add(edge)
      if (!incoming(edge.target).some(isLive) && skip(edge.target)) {
        pending.push(...outgoing(edge.target))
      }
    }
  }

  return {
    incoming,
    outgoing,
    isLive,
    isAbandoned,
    complete: (node, routing, kept) =>
      abandon(
        outgoing(node.id).filter(
          (edge) => edge.target !== kept && !completionFollowsEdge(node, edge, routing)
        )
      ),
    leave: (stepIds) => abandon(stepIds.flatMap((stepId) => outgoing(stepId))),
  }
}
