/**
 * "Run this step" — execute a single node (plus any ancestors that lack data),
 * reusing pinned / last-run upstream outputs instead of re-running the whole
 * upstream. This is the n8n "execute step" experience.
 *
 * Contrast with the orchestrator's `startStepId` ("Run from here"), which runs
 * the target node AND everything downstream. Here we bound the run to the
 * ancestor cone, seed ancestors that already have data, and only execute the
 * target + ancestors without data.
 */

import { createGraphScope } from "@/lib/workflow/definition/graph-scope"
import { decisionInOutput } from "@/lib/workflow/editor/node-handles"
import { createEdgeFlow } from "./edge-flow"
import { runWorkflow, type RunWorkflowResult } from "./orchestrator"
import { getLatestRunResults } from "./latest-run-outputs"
import type { ReusedStepResult } from "./event-log"
import type { SecretResolver } from "./secret-resolver"
import { assertRunnableAlone } from "./step-scope"
import { createWorkflowGraphIndex } from "./topo-sort"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowStepRouting,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"

export interface RunSingleNodeInput {
  workflow: VisualWorkflow
  nodeId: string
  secretResolver?: SecretResolver
  signal?: AbortSignal
  /**
   * Override the latest-run lookup (tests inject; production reads the event
   * log via `getLatestRunResults`).
   */
  latestResults?: Record<string, ReusedStepResult>
  /** What {@link planSingleNode} answered, when the caller has already asked. */
  plan?: SingleNodePlan
  /** Start inputs the nodes read as `$trigger.payload.<field>`. */
  inputs?: Record<string, unknown>
  /** Pre-minted run id, so a caller can hand it back before the run ends. */
  runId?: string
  /** Who asked for the run (a paired phone's preview records its device). */
  triggeredBy?: WorkflowTriggeredFrom
  /** Called once the run row exists. */
  onPersisted?: (runId: string) => void
}

/** All transitive ancestors of `nodeId` (excludes the node itself). */
export function ancestorsOf(workflow: VisualWorkflow, nodeId: string): Set<string> {
  const incoming = new Map<string, string[]>()
  for (const e of workflow.edges) {
    const arr = incoming.get(e.target)
    if (arr) arr.push(e.source)
    else incoming.set(e.target, [e.source])
  }
  const result = new Set<string>()
  const queue: string[] = [nodeId]
  while (queue.length > 0) {
    const cur = queue.shift() as string
    for (const src of incoming.get(cur) ?? []) {
      if (!result.has(src)) {
        result.add(src)
        queue.push(src)
      }
    }
  }
  // Guard against a cycle through the target re-adding itself.
  result.delete(nodeId)
  return result
}

/** What running one step alone does with the steps before it. */
export interface SingleNodePlan {
  /** Every step before it, whatever becomes of it. */
  ancestors: string[]
  /** Outputs that stand in for running a step. */
  seedOutputs: Record<string, unknown>
  /** The way each of those leads on. */
  seedRouting: Record<string, WorkflowStepRouting>
  /** Steps with no data that run for real first, in no particular order. */
  runs: string[]
  /** Steps whose pinned data is used. */
  pinned: string[]
  /** Steps whose output of the latest run is used. */
  reused: string[]
}

/**
 * Decide which earlier steps run for real. Triggers are left out: they start
 * nothing outside the workflow. So is a step on a route that the reused data
 * says was not taken, because the run skips it again.
 */
export async function planSingleNode(
  workflow: VisualWorkflow,
  nodeId: string,
  latestResults?: Record<string, ReusedStepResult>
): Promise<SingleNodePlan> {
  assertRunnableAlone(workflow, nodeId)
  const ancestors = [...ancestorsOf(workflow, nodeId)]
  const latest = latestResults ?? (await getLatestRunResults(workflow.id, { anyStatus: true }))
  const pin = workflow.pinData ?? {}
  const pinned = ancestors.filter((id) => Object.hasOwn(pin, id))
  const reused = ancestors.filter((id) => !Object.hasOwn(pin, id) && Object.hasOwn(latest, id))
  const seedOutputs = Object.fromEntries([
    ...pinned.map((id) => [id, pin[id]]),
    ...reused.map((id) => [id, latest[id].output]),
  ]) as Record<string, unknown>

  const graph = createWorkflowGraphIndex(workflow)
  const skipped = new Set<string>()
  const flow = createEdgeFlow(graph, skipped, (id) => {
    if (skipped.has(id) || Object.hasOwn(seedOutputs, id)) return false
    skipped.add(id)
    return true
  })
  const seedRouting: SingleNodePlan["seedRouting"] = {}
  for (const [id, output] of Object.entries(seedOutputs)) {
    const node = graph.nodeById.get(id)
    if (!node) continue
    const decision = decisionInOutput({ kind: node.type, params: node.data.params }, output)
    seedRouting[id] = {
      ...(decision !== undefined ? { decision } : {}),
      // A reused failure that the workflow handled went down its error route.
      ...(reused.includes(id) && latest[id].route ? { route: latest[id].route } : {}),
    }
    flow.complete(node, seedRouting[id])
  }
  const isAncestor = new Set(ancestors)
  const runs = createGraphScope(workflow.nodes)
    .topLevel.filter(
      ({ id, type, data }) =>
        isAncestor.has(id) &&
        !Object.hasOwn(seedOutputs, id) &&
        !skipped.has(id) &&
        !data.disabled &&
        !type.startsWith("trigger.")
    )
    .map(({ id }) => id)
  return { ancestors, seedOutputs, seedRouting, runs, pinned, reused }
}

export async function runSingleNode(input: RunSingleNodeInput): Promise<RunWorkflowResult> {
  const { workflow, nodeId } = input
  const { ancestors, seedOutputs, seedRouting } =
    input.plan ?? (await planSingleNode(workflow, nodeId, input.latestResults))

  const restrictToStepIds = [nodeId, ...ancestors]
  const trigger: TriggerEvent = {
    workflowId: workflow.id,
    kind: "trigger.manual",
    payload: input.inputs ?? {},
    originAt: Date.now(),
  }

  return runWorkflow({
    workflow,
    trigger,
    seedOutputs,
    seedRouting,
    restrictToStepIds,
    honorPinData: true,
    secretResolver: input.secretResolver,
    signal: input.signal,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.triggeredBy ? { triggeredBy: input.triggeredBy } : {}),
    ...(input.onPersisted ? { onPersisted: input.onPersisted } : {}),
  })
}
