/**
 * Where each step of a graph runs, and which steps a full run reaches.
 *
 * A step runs in the body of its nearest `flow.loop` ancestor, or at the top
 * level. Visual groups are transparent and annotations never run. The
 * validator, the editor's diagnostics, the scheduler and the loop runtime all
 * read the graph through this module, so what the editor says about a step is
 * what the run does with it.
 */

import type {
  VisualWorkflow,
  WorkflowEdge,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"

type ScopeNode = Pick<WorkflowNode, "id" | "type" | "parentId">

export interface GraphScope<N extends ScopeNode = WorkflowNode> {
  /** The loop whose body the node belongs to; `undefined` at the top level. */
  loopOf(nodeId: string): string | undefined
  /** Steps that run at the top level, in graph order. */
  topLevel: readonly N[]
  /** Steps that run in the loop's own body, in graph order. */
  bodyOf(loopId: string): readonly N[]
}

/** Notes and group frames: drawn on the canvas, never executed. */
export function isAnnotation(node: Pick<WorkflowNode, "type">): boolean {
  return node.type.startsWith("annotation.")
}

export function createGraphScope<N extends ScopeNode>(nodes: readonly N[]): GraphScope<N> {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const loops = new Map<string, string | undefined>()

  const loopOf = (nodeId: string): string | undefined => {
    if (loops.has(nodeId)) return loops.get(nodeId)
    // A cycle of parents ends here as "no loop"; validation reports it.
    loops.set(nodeId, undefined)
    const parentId = byId.get(nodeId)?.parentId
    const parent = parentId === undefined ? undefined : byId.get(parentId)
    const loop = !parent ? undefined : parent.type === "flow.loop" ? parent.id : loopOf(parent.id)
    loops.set(nodeId, loop)
    return loop
  }

  const topLevel: N[] = []
  const bodies = new Map<string, N[]>()
  for (const node of nodes) {
    if (isAnnotation(node)) continue
    const loop = loopOf(node.id)
    if (loop === undefined) topLevel.push(node)
    else if (bodies.has(loop)) bodies.get(loop)!.push(node)
    else bodies.set(loop, [node])
  }
  return { loopOf, topLevel, bodyOf: (loopId) => bodies.get(loopId) ?? [] }
}

/** The given nodes and everything their containers hold. */
export function subtreeOf(
  nodes: readonly { id: string; parentId?: string }[],
  ids: Iterable<string>
): Set<string> {
  const children = nodes.flatMap(({ id, parentId }) =>
    parentId === undefined ? [] : [{ source: parentId, target: id }]
  )
  return reachableFrom(ids, children)
}

/** Every node `roots` lead to over the edges, the roots included. */
export function reachableFrom(
  roots: Iterable<string>,
  edges: readonly Pick<WorkflowEdge, "source" | "target">[]
): Set<string> {
  const targets = new Map<string, string[]>()
  for (const { source, target } of edges) {
    if (targets.has(source)) targets.get(source)!.push(target)
    else targets.set(source, [target])
  }
  const reached = new Set(roots)
  // A Set visits what is added while it is being iterated.
  for (const id of reached) for (const target of targets.get(id) ?? []) reached.add(target)
  return reached
}

/**
 * The top-level steps a run of the whole graph can reach: what its triggers
 * lead to, or only the ones `starts` accepts. A graph without a trigger is only
 * run by hand and starts at every step nothing leads to, except `flow.catch`,
 * which the failure phase starts.
 */
export function stepsOfFullRun(
  workflow: Pick<VisualWorkflow, "nodes" | "edges">,
  scope: GraphScope<ScopeNode> = createGraphScope(workflow.nodes),
  starts: (trigger: ScopeNode) => boolean = () => true
): Set<string> {
  const triggers = scope.topLevel.filter((node) => node.type.startsWith("trigger."))
  const entered = new Set(workflow.edges.map((edge) => edge.target))
  const roots =
    triggers.length > 0
      ? triggers.filter(starts)
      : scope.topLevel.filter((node) => !entered.has(node.id) && node.type !== "flow.catch")
  return reachableFrom(
    roots.map((node) => node.id),
    workflow.edges
  )
}
