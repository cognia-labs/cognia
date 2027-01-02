/**
 * "Extract to a sub-workflow": moves the selected steps into a workflow of
 * their own and leaves one `flow.subworkflow` step in their place, so that the
 * parent does what it did before.
 *
 * The steps keep their ids, so references among them hold. A value they read
 * from outside becomes an input of the call, and a value the rest of the
 * parent reads from them comes back through an `io.output` step. A selection
 * one call cannot stand for is refused with the reason, before anything is
 * written.
 *
 * Triggers, `flow.catch` and the steps that answer the run's caller belong to
 * the parent's run and stay there.
 */

import { nanoid } from "nanoid"

import type {
  VisualWorkflow,
  WorkflowEdge,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import {
  createGraphScope,
  isAnnotation,
  reachableFrom,
  subtreeOf,
} from "@/lib/workflow/definition/graph-scope"
import {
  expressionHead,
  mapExpressions,
  mapStrings,
  type ExpressionHead,
} from "@/lib/workflow/definition/node-references"
import {
  ALWAYS,
  NEVER,
  only,
  sameCondition,
  stepConditions,
  type Condition,
} from "@/lib/workflow/definition/step-conditions"
import { isItemExpression } from "@/lib/workflow/nodes/shared/item-expressions"
import { tokenize } from "@/lib/workflow/runtime/expression"
import { defaultTypeVersionFor } from "./node-handles"

/** Why one call cannot stand for the selection. `stepId` names a step to look at. */
export type ExtractionRefusal =
  /** No step of the selection can move. */
  | { reason: "empty" }
  /** The steps run in different loops. */
  | { reason: "loops" }
  /** The step sets or ends the loop around the selection. */
  | { reason: "loopControl"; stepId: string }
  /** The step sits between two selected ones without being selected. */
  | { reason: "between"; stepId: string }
  /** The selection is entered at steps that do not always run together. */
  | { reason: "entry"; stepId: string }
  /** What follows the selection only runs on some of its routes. */
  | { reason: "exit"; stepId: string }
  /** The step works on whatever the step before it produced. */
  | { reason: "previous"; stepId: string }
  /** The step's script reads the event that started the run. */
  | { reason: "trigger"; stepId: string }

export type SubworkflowDraft = Pick<
  VisualWorkflow,
  "nodes" | "edges" | "settings" | "credentials" | "variables" | "pinData" | "staticData"
>

export interface SubworkflowExtraction {
  child: SubworkflowDraft
  /**
   * The workflow this was worked out on, with the call in place of the
   * extracted steps. It fits no other graph: one edited since has to be
   * extracted from again.
   */
  withCall(call: { workflowId: string; label: string }): {
    workflow: VisualWorkflow
    callId: string
  }
}

export interface ExtractionLabels {
  /** The child's manual trigger. */
  trigger: string
  /** The child's `io.output` step. */
  output: string
}

/** Steps that start the parent's run or answer whoever started it. */
const PARENT_KINDS: ReadonlySet<string> = new Set([
  "flow.catch",
  "io.output",
  "io.answer",
  "io.webhook.respond",
])
/** Steps that act on the loop around them. */
const LOOP_CONTROL_KINDS: ReadonlySet<string> = new Set(["flow.set", "flow.break", "flow.continue"])
/** Steps whose input is the output of the step before them, not a param. */
const PREVIOUS_OUTPUT_KINDS: ReadonlySet<string> = new Set([
  "data.transform",
  "data.aggregate",
  "flow.join",
])
/** What `flow.subworkflow` puts next to `input` in the child's payload. */
const PAYLOAD_KEYS = ["input", "parentRunId", "parentStepId", "depth"]

type Point = WorkflowNode["position"]

const staysInParent = (node: WorkflowNode): boolean =>
  node.type.startsWith("trigger.") || PARENT_KINDS.has(node.type)

/** The author's script of the step, if it has one. */
function scriptOf(node: WorkflowNode): string {
  const { code, reducerExpression } = node.data.params as Record<string, unknown>
  const script =
    node.type === "data.code"
      ? code
      : node.type === "data.aggregate"
        ? reducerExpression
        : undefined
  return typeof script === "string" ? script : ""
}

function readsPreviousOutput(node: WorkflowNode): boolean {
  if (node.type === "io.output") return node.data.params.value === undefined
  return PREVIOUS_OUTPUT_KINDS.has(node.type) || /\bupstream\b/.test(scriptOf(node))
}

/** A name for a value, taken from the end of its expression, unique in `taken`. */
function nameFor(candidates: readonly (string | undefined)[], taken: Set<string>): string {
  const words = candidates.map((text) =>
    text?.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")
  )
  const base = words.find((text) => text && /^[A-Za-z_]/.test(text)) ?? "value"
  let name = base
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}`
  taken.add(name)
  return name
}

export function extractSubworkflow(
  workflow: VisualWorkflow,
  selectedIds: readonly string[],
  labels: ExtractionLabels
): SubworkflowExtraction | ExtractionRefusal {
  const { nodes, edges } = workflow
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const scope = createGraphScope(nodes)

  // ── what moves ───────────────────────────────────────────────────────────
  const selected = selectedIds.filter((id) => byId.has(id) && !staysInParent(byId.get(id)!))
  const subtree = subtreeOf(nodes, selected)
  const inMovedLoop = (id: string): boolean => {
    const loop = scope.loopOf(id)
    return loop !== undefined && subtree.has(loop)
  }
  const moved = new Set(
    [...subtree].filter((id) => !staysInParent(byId.get(id)!) || inMovedLoop(id))
  )
  const steps = nodes.filter((node) => moved.has(node.id) && !isAnnotation(node))
  if (steps.length === 0) return { reason: "empty" }

  /** Steps the child runs at its top level; the others run in a moved loop. */
  const top = steps.filter((node) => !inMovedLoop(node.id))
  const loops = new Set(top.map((node) => scope.loopOf(node.id)))
  if (loops.size > 1) return { reason: "loops" }
  const [outerLoop] = loops
  const control = top.find((node) => LOOP_CONTROL_KINDS.has(node.type))
  if (outerLoop !== undefined && control) return { reason: "loopControl", stepId: control.id }

  const internal = edges.filter((edge) => moved.has(edge.source) && moved.has(edge.target))
  const inbound = edges.filter((edge) => !moved.has(edge.source) && moved.has(edge.target))
  const outbound = edges.filter((edge) => moved.has(edge.source) && !moved.has(edge.target))
  const after = reachableFrom(
    outbound.map((edge) => edge.target),
    edges.filter((edge) => !moved.has(edge.source) && !moved.has(edge.target))
  )
  const back = inbound.find((edge) => after.has(edge.source))
  if (back) return { reason: "between", stepId: back.source }

  // ── when it runs ─────────────────────────────────────────────────────────
  const siblings = outerLoop === undefined ? scope.topLevel : scope.bodyOf(outerLoop)
  const triggers = siblings.filter((node) => node.type.startsWith("trigger."))
  const entered = new Set(edges.map((edge) => edge.target))
  const startOf = (node: WorkflowNode): Condition => {
    if (node.type === "flow.catch") return only("failure")
    if (triggers.includes(node)) return triggers.length === 1 ? ALWAYS : only(node.id)
    return triggers.length === 0 && !entered.has(node.id) ? ALWAYS : NEVER
  }
  const inParent = stepConditions(
    siblings,
    edges,
    new Map(siblings.map((node) => [node.id, startOf(node)]))
  )
  const doors = top.filter(
    (node) => !entered.has(node.id) || inbound.some((edge) => edge.target === node.id)
  )
  const opens = (node: WorkflowNode): Condition =>
    entered.has(node.id)
      ? inParent.through(inbound.filter((edge) => edge.target === node.id))
      : startOf(node)
  const reached = doors.filter((node) => !sameCondition(opens(node), NEVER))
  // Nothing leads to the selection yet: every way in is one of the child's.
  const entries = reached.length > 0 ? reached : doors
  const stray = entries.find((node) => !sameCondition(opens(node), opens(entries[0])))
  if (stray) return { reason: "entry", stepId: stray.id }

  const inChild = stepConditions(top, internal, new Map(entries.map((node) => [node.id, ALWAYS])))
  for (const target of new Set(outbound.map((edge) => edge.target))) {
    const exits = outbound.filter((edge) => edge.target === target)
    if (!sameCondition(inChild.through(exits), ALWAYS)) {
      return { reason: "exit", stepId: exits[0].source }
    }
  }

  // ── what it reads without naming it ──────────────────────────────────────
  const reader =
    entries.find(readsPreviousOutput) ??
    outbound
      .map((edge) => byId.get(edge.target)!)
      .find((node) => readsPreviousOutput(node) && !answersWithOneStep(node))
  if (reader) return { reason: "previous", stepId: reader.id }
  const eventReader = steps.find((node) => /\btrigger\b/.test(scriptOf(node)))
  if (eventReader) return { reason: "trigger", stepId: eventReader.id }

  /** An `io.output` without a value answers with the one step before it. */
  function answersWithOneStep(node: WorkflowNode): boolean {
    return node.type === "io.output" && edges.filter((edge) => edge.target === node.id).length === 1
  }

  // ── values in ────────────────────────────────────────────────────────────
  const inputs = new Map<string, string>()
  const inputNames = new Set(PAYLOAD_KEYS)
  const inputFor = (expression: string, head: ExpressionHead): string => {
    const read = expression.trim()
    let name = inputs.get(read)
    if (name === undefined) {
      const field = tokenize(read)
        .slice(1)
        .findLast((token) => token.kind === "field" || token.kind === "key")
      const step = head.id === undefined ? undefined : byId.get(head.id)?.data.label
      name = nameFor([field && "name" in field ? field.name : undefined, step], inputNames)
      inputs.set(read, name)
    }
    return `$trigger.payload.input.${name}`
  }
  const comesFromOutside = (
    node: WorkflowNode,
    path: readonly (string | number)[],
    head: ExpressionHead
  ): boolean => {
    if (head.id !== undefined) return !moved.has(head.id)
    if (head.name === "$trigger") return true
    if (outerLoop === undefined || !["$item", "$loop", "$static"].includes(head.name)) return false
    // A loop evaluates these two inside its own iterations.
    const ownLoop =
      node.type === "flow.loop" && ["output", "whileExpression"].includes(`${path[0]}`)
    const ownItem = head.name === "$item" && isItemExpression(node.type, path)
    return !inMovedLoop(node.id) && !ownLoop && !ownItem
  }
  const withInputs = (node: WorkflowNode): WorkflowNode => {
    const params = mapStrings(node.data.params, (text, path) => {
      const replace = (expression: string, head: ExpressionHead) =>
        comesFromOutside(node, path, head) ? ` ${inputFor(expression, head)} ` : undefined
      if (isItemExpression(node.type, path) && !text.includes("{{")) {
        const head = expressionHead(text)
        return (head && replace(text, head)?.trim()) ?? text
      }
      return mapExpressions(text, replace)
    })
    return { ...node, data: { ...node.data, params } }
  }

  // ── values out ───────────────────────────────────────────────────────────
  const outputs = new Map<string, string>()
  const outputNames = new Set<string>()
  const readSteps = new Set<string>()
  const outputFor = (id: string, whole: string): string => {
    const read = `$node['${id}']${whole}`
    let name = outputs.get(read)
    if (name === undefined) {
      name = nameFor([byId.get(id)!.data.label, id], outputNames)
      outputs.set(read, name)
      readSteps.add(topStepOf(id))
    }
    return name
  }
  /** The step of the child's top level that `id` is, or runs in. */
  function topStepOf(id: string): string {
    return inMovedLoop(id) ? topStepOf(scope.loopOf(id)!) : id
  }
  /** `node` reading what the moved steps produced from the call `callId`. */
  const withOutputs = (node: WorkflowNode, callId: string): WorkflowNode => {
    const params = mapStrings(node.data.params, (text) =>
      mapExpressions(text, (expression, { name, id }) => {
        if (id === undefined || !moved.has(id)) return undefined
        const [, whole = "", rest = ""] =
          /^\s*\$nodes?\s*\[[^\]]*\]\s*(\.out(?![A-Za-z0-9_$]))?([\s\S]*)$/.exec(expression) ?? []
        return ` ${name}['${callId}'].output.value.${outputFor(id, whole)}${rest.trimEnd()} `
      })
    )
    return { ...node, data: { ...node.data, params } }
  }
  /** Parent steps as they stay, an implicit answer spelled out first. */
  const stays = (all: readonly WorkflowNode[]): WorkflowNode[] =>
    all
      .filter((node) => !moved.has(node.id))
      .map((node) => {
        const source = outbound.find((edge) => edge.target === node.id)?.source
        if (source === undefined || !readsPreviousOutput(node)) return node
        const params = { ...node.data.params, value: `{{ $node['${source}'] }}` }
        return { ...node, data: { ...node.data, params } }
      })
  // Collects what the child has to answer with; the call's id does not matter here.
  for (const node of stays(nodes)) withOutputs(node, "")

  // ── the child ────────────────────────────────────────────────────────────
  /** `node` held by the nearest container that `holds`, at the same place on the canvas. */
  const heldBy = (node: WorkflowNode, holds: (id: string) => boolean): WorkflowNode => {
    let { parentId, position } = node
    while (parentId !== undefined && !holds(parentId)) {
      const parent = byId.get(parentId)
      if (parent) position = plus(position, parent.position)
      parentId = parent?.parentId
    }
    if (parentId === node.parentId) return node
    const { parentId: _parentId, ...free } = node
    return { ...free, position, ...(parentId === undefined ? {} : { parentId }) }
  }

  const childNodes = nodes
    .filter((node) => moved.has(node.id))
    .map((node) => withInputs(heldBy(node, (id) => moved.has(id))))
  const places = childNodes.filter((node) => node.parentId === undefined).map((n) => n.position)
  const left = Math.min(...places.map((place) => place.x))
  const right = Math.max(...places.map((place) => place.x))
  const middle = places.reduce((sum, place) => sum + place.y, 0) / places.length
  const triggerId = `n_${nanoid(8)}`
  const childEdge = (source: string, target: string): WorkflowEdge => ({
    id: `e_${nanoid(8)}`,
    source,
    target,
  })
  const child: SubworkflowDraft = {
    nodes: [
      {
        id: triggerId,
        type: "trigger.manual",
        typeVersion: defaultTypeVersionFor("trigger.manual"),
        position: { x: left - 300, y: middle },
        data: { label: labels.trigger, params: {} },
      },
      ...childNodes,
    ],
    edges: [...entries.map((node) => childEdge(triggerId, node.id)), ...internal],
    settings: workflow.settings,
    ...(workflow.variables ? { variables: workflow.variables } : {}),
    ...(workflow.staticData ? { staticData: workflow.staticData } : {}),
  }
  if (outputs.size > 0) {
    const outputId = `n_${nanoid(8)}`
    const leadsOn = new Set(internal.map((edge) => edge.source))
    // The answer is the run's only end, reached after every step it reads.
    const ends = top.filter((node) => readSteps.has(node.id) || !leadsOn.has(node.id))
    const wires = ends.map((node) => childEdge(node.id, outputId))
    child.nodes.push({
      id: outputId,
      type: "io.output",
      typeVersion: defaultTypeVersionFor("io.output"),
      position: { x: right + 300, y: middle },
      data: {
        label: labels.output,
        params: {
          value: Object.fromEntries([...outputs].map(([read, name]) => [name, `{{ ${read} }}`])),
        },
      },
    })
    if (!sameCondition(inChild.through(wires), ALWAYS))
      wires.unshift(childEdge(triggerId, outputId))
    child.edges.push(...wires)
  }
  const pins = Object.entries(workflow.pinData ?? {}).filter(([id]) => moved.has(id))
  if (pins.length > 0) child.pinData = Object.fromEntries(pins)
  const written = JSON.stringify(childNodes)
  const credentials = Object.entries(workflow.credentials ?? {}).filter(([id]) =>
    written.includes(JSON.stringify(id))
  )
  if (credentials.length > 0) child.credentials = Object.fromEntries(credentials)

  // ── the parent ───────────────────────────────────────────────────────────
  const outermost = nodes.filter(
    (node) => moved.has(node.id) && !(node.parentId !== undefined && moved.has(node.parentId))
  )
  const holders = new Set(outermost.map((node) => node.parentId))
  const holder = holders.size === 1 ? [...holders][0] : outerLoop
  const centre = outermost
    .map((node) => heldBy(node, (id) => id === holder).position)
    .reduce(plus, { x: 0, y: 0 })

  return {
    child,
    withCall: ({ workflowId, label }) => {
      const callId = `n_${nanoid(8)}`
      const input = Object.fromEntries([...inputs].map(([read, name]) => [name, `{{ ${read} }}`]))
      const call: WorkflowNode = {
        id: callId,
        type: "flow.subworkflow",
        typeVersion: defaultTypeVersionFor("flow.subworkflow"),
        ...(holder === undefined ? {} : { parentId: holder }),
        position: { x: centre.x / outermost.length, y: centre.y / outermost.length },
        data: { label, params: { workflowId, ...(inputs.size > 0 ? { input } : {}) } },
      }
      const kept = stays(nodes).map((node) =>
        heldBy(withOutputs(node, callId), (id) => !moved.has(id))
      )
      const pinData = Object.entries(workflow.pinData ?? {}).filter(([id]) => !moved.has(id))
      return {
        callId,
        workflow: {
          ...workflow,
          nodes: [...kept, call],
          edges: [
            ...workflow.edges.filter((edge) => !moved.has(edge.source) && !moved.has(edge.target)),
            ...once(inbound, (e) => [e.source, e.sourceHandle ?? e.label]).map((edge) => {
              const { targetHandle: _targetHandle, ...rest } = edge
              return { ...rest, id: `e_${nanoid(8)}`, target: callId }
            }),
            ...once(outbound, (e) => [e.target, e.targetHandle]).map((edge) => ({
              ...childEdge(callId, edge.target),
              ...(edge.targetHandle === undefined ? {} : { targetHandle: edge.targetHandle }),
            })),
          ],
          pinData: pinData.length > 0 ? Object.fromEntries(pinData) : undefined,
        },
      }
    },
  }
}

const plus = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y })

function once(edges: readonly WorkflowEdge[], key: (edge: WorkflowEdge) => unknown[]) {
  return [...new Map(edges.map((edge) => [JSON.stringify(key(edge)), edge])).values()]
}
