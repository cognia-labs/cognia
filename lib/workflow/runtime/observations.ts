/**
 * Steps that read something outside the run which moves on without it, such as
 * an app window (`observes` on their executor registration).
 *
 * What such a step returned stands for the moment it ran. A run that is taken
 * up again later, or started from a later step, must not act on it, so the
 * observation runs again before a step that uses it. History keeps only what
 * is worth reading later: no image bytes, no credential that has expired.
 */

import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

import { subtreeOf } from "@/lib/workflow/definition/graph-scope"
import { referencedSteps } from "@/lib/workflow/definition/node-references"
import { getExecutor } from "@/lib/workflow/nodes/registry"

import { createEdgeFlow } from "./edge-flow"
import type { StepRouting } from "./idempotency"
import type { WorkflowGraphIndex } from "./topo-sort"

function observationOf(node: Pick<WorkflowNode, "type" | "typeVersion">) {
  return getExecutor(node.type, node.typeVersion)?.observes
}

/** What the run's history keeps of a step's output. */
export function recordedOutput(
  node: Pick<WorkflowNode, "type" | "typeVersion">,
  output: unknown
): unknown {
  if (typeof output !== "object" || output === null) return output
  const observation = observationOf(node)
  return observation ? observation.record(output) : output
}

/** One level of a graph: the top level, or the body of a loop. */
export interface GraphLevel {
  steps: readonly WorkflowNode[]
  graph: WorkflowGraphIndex
  /** Every node of the workflow, to see what the body of a loop refers to. */
  allNodes: readonly WorkflowNode[]
}

/**
 * The observations among the `settled` steps that a `pending` step uses, over a
 * connection or by reference, each with the steps that use it. An observation
 * that has to run again uses others in turn.
 */
export function observationsToRepeat(
  { steps, graph, allNodes }: GraphLevel,
  pending: Iterable<string>,
  settled: (stepId: string) => boolean
): Map<string, Set<string>> {
  const repeat = new Map<string, Set<string>>()
  const candidates = new Set(
    steps
      .filter((step) => settled(step.id) && !step.data.disabled && observationOf(step))
      .map((step) => step.id)
  )
  if (candidates.size === 0) return repeat

  const byId = new Map(allNodes.map((node) => [node.id, node]))
  const uses = (stepId: string): string[] => {
    const inside = byId.get(stepId)?.type === "flow.loop" ? subtreeOf(allNodes, [stepId]) : [stepId]
    return [
      ...(graph.incomingEdgesByNode.get(stepId) ?? []).map((edge) => edge.source),
      ...[...inside].flatMap((id) => [...referencedSteps(byId.get(id)?.data.params)]),
    ]
  }
  // A Set visits what is added while it is being iterated.
  const users = new Set(pending)
  for (const user of users) {
    for (const used of uses(user)) {
      if (!candidates.has(used) || used === user) continue
      if (!repeat.has(used)) repeat.set(used, new Set())
      repeat.get(used)!.add(user)
      users.add(used)
    }
  }
  return repeat
}

interface RecordedSteps {
  has(stepId: string): boolean
  routing(stepId: string): StepRouting | undefined
}

/**
 * The recorded observations of a level that a resumed run takes again. One that
 * failed and was handled stays as it is: its failure already sent the run on.
 */
export function outdatedObservations(
  level: GraphLevel,
  recorded: RecordedSteps,
  skipped: ReadonlySet<string> = new Set()
): string[] {
  const pending = stepsStillToRun(level, recorded, skipped)
  const usable = (id: string) =>
    recorded.has(id) && !skipped.has(id) && recorded.routing(id)?.route === undefined
  return [...observationsToRepeat(level, pending, usable).keys()]
}

/**
 * The steps of a level that a resumed run still has to run: the ones with no
 * recorded result that no recorded decision leads away from.
 */
function stepsStillToRun(
  { steps, graph }: GraphLevel,
  recorded: RecordedSteps,
  skipped: ReadonlySet<string>
): string[] {
  const left = new Set(skipped)
  const flow = createEdgeFlow(graph, left, (stepId) => {
    if (left.has(stepId) || recorded.has(stepId)) return false
    left.add(stepId)
    return true
  })
  for (const step of steps) {
    if (left.has(step.id)) continue
    if (step.data.disabled) {
      left.add(step.id)
      flow.leave([step.id])
    } else if (recorded.has(step.id)) {
      flow.complete(step, recorded.routing(step.id) ?? {})
    }
  }
  return steps.map((step) => step.id).filter((id) => !left.has(id) && !recorded.has(id))
}
