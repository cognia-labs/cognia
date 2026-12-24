/**
 * When a step runs, told from the graph alone: which routes a run has to take
 * for the step to be reached. The rules are the scheduler's
 * (`completionFollowsEdge`): a routing step follows the edges of its decision,
 * a failure follows the error edges, everything else follows every edge.
 *
 * Two steps with the same condition always run together or not at all.
 */

import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { outputHandlesFor } from "@/lib/workflow/editor/node-handles"
import { isErrorEdge } from "@/lib/workflow/runtime/node-failure"

/** Any one of these sets of route choices leads to the step. */
export type Condition = readonly (readonly string[])[]

export const ALWAYS: Condition = [[]]
export const NEVER: Condition = []

/** Kinds that decide by the edge's name without declaring handles for it. */
const ROUTES_BY_EDGE_NAME: ReadonlySet<string> = new Set(["ai.classify", "action.editor.saveAll"])

/** Past this many alternatives a step counts as a condition of its own. */
const MAX_ALTERNATIVES = 64

export interface StepConditions {
  /** When the step runs. */
  of(nodeId: string): Condition
  /** When the run gets to the end of any of these edges. */
  through(edges: readonly WorkflowEdge[]): Condition
}

export function sameCondition(a: Condition, b: Condition): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

const choice = (nodeId: string, about: string, taken: string): string =>
  JSON.stringify([nodeId, about, taken])

/** The condition of a start the graph does not explain, such as one trigger of several. */
export function only(reason: string): Condition {
  return [[choice(reason, "started", "yes")]]
}

/**
 * The conditions of a graph's steps. `roots` says when the steps a run enters
 * by itself are entered; other steps run only when an edge leads to them.
 */
export function stepConditions(
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
  roots: ReadonlyMap<string, Condition>
): StepConditions {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const inbound = new Map<string, WorkflowEdge[]>()
  const canFail = new Set<string>()
  for (const edge of edges) {
    inbound.set(edge.target, [...(inbound.get(edge.target) ?? []), edge])
    if (isErrorEdge(edge)) canFail.add(edge.source)
  }

  /** Every way the question behind a choice can turn out, where that is known. */
  const outcomes = new Map<string, readonly string[]>()
  const pick = (nodeId: string, about: string, taken: string, all?: readonly string[]): string => {
    const picked = choice(nodeId, about, taken)
    if (all?.includes(taken)) {
      outcomes.set(
        picked,
        all.map((other) => choice(nodeId, about, other))
      )
    }
    return picked
  }

  /** The choices the source of `edge` has to make for the run to follow it. */
  const choicesFor = (node: WorkflowNode, edge: WorkflowEdge): string[] => {
    const results = ["done", "failed"]
    if (isErrorEdge(edge)) return [pick(node.id, "result", "failed", results)]
    const picks = canFail.has(node.id) ? [pick(node.id, "result", "done", results)] : []
    const handles = outputHandlesFor({ kind: node.type, params: node.data.params })
    const route = edge.sourceHandle ?? edge.label
    if (handles) {
      const all = handles.map((handle) => handle.id)
      picks.push(pick(node.id, "route", route ?? "default", all))
    } else if (route !== undefined && ROUTES_BY_EDGE_NAME.has(node.type)) {
      picks.push(pick(node.id, "route", route))
    }
    return picks
  }

  const holds = (chosen: readonly string[], known: readonly string[][]): boolean =>
    known.some((term) => term.every((item) => chosen.includes(item)))

  const simplify = (terms: Condition): Condition => {
    let current = [...new Map(terms.map((t) => [JSON.stringify([...t].sort()), t])).values()].map(
      (term) => [...term].sort()
    )
    for (;;) {
      current = current.filter(
        (term) => !current.some((other) => other.length < term.length && holds(term, [other]))
      )
      // `x and true` with `x and false` is `x`: the choice does not matter.
      const settled = current.flatMap((term) =>
        term.flatMap((item) => {
          const rest = term.filter((other) => other !== item)
          const all = outcomes.get(item)
          return all?.every((other) => holds([...rest, other], current)) ? [rest] : []
        })
      )
      if (settled.length === 0) break
      const known = new Set(current.map((term) => JSON.stringify(term)))
      const added = settled.filter((term) => !known.has(JSON.stringify(term)))
      if (added.length === 0) break
      current = [...current, ...new Map(added.map((t) => [JSON.stringify(t), t])).values()]
    }
    return current
      .map((term) => JSON.stringify(term))
      .sort()
      .map((term) => JSON.parse(term))
  }

  const conditions = new Map<string, Condition>()
  const through = (taken: readonly WorkflowEdge[]): Condition =>
    simplify(
      taken.flatMap((edge) => {
        const source = byId.get(edge.source)
        if (!source) return []
        const picks = choicesFor(source, edge)
        return of(source.id).flatMap((term) => {
          const both = [...new Set([...term, ...picks])]
          return contradicts(both) ? [] : [both]
        })
      })
    )
  /** Two answers to one question, such as `true` and `false` of one branch. */
  const contradicts = (term: readonly string[]): boolean => {
    const answered = term.map((item) => JSON.stringify(JSON.parse(item).slice(0, 2)))
    return new Set(answered).size < answered.length
  }
  const of = (nodeId: string): Condition => {
    const known = conditions.get(nodeId)
    if (known) return known
    // A cycle ends here as "never"; validation reports it.
    conditions.set(nodeId, NEVER)
    const node = byId.get(nodeId)
    if (!node || node.data.disabled) return NEVER
    const reached = simplify([
      ...(roots.get(nodeId) ?? NEVER),
      ...through(inbound.get(nodeId) ?? []),
    ])
    const condition =
      reached.length > MAX_ALTERNATIVES ? [[choice(nodeId, "reached", "yes")]] : reached
    conditions.set(nodeId, condition)
    return condition
  }

  return { of, through }
}
