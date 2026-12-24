/**
 * Connection validator — gates the edges users can draw on the canvas.
 *
 * Rules (kept simple and conservative — better to allow than to block, since
 * the orchestrator will catch real graph errors at run time):
 *
 *   1. Triggers are sources only. They cannot be the `target` of any edge.
 *   2. Annotations (note / group) are display-only. They cannot connect to
 *      anything in either direction.
 *   3. Self-loops are forbidden (source === target).
 *   4. Duplicate edges (same source+target+sourceHandle+targetHandle) are
 *      forbidden — the user almost never wants two parallel identical edges,
 *      and the orchestrator treats them as one anyway.
 *
 * Returns either `{ valid: true }` or `{ valid: false, reason }`. Callers
 * surface `reason` to the user via toast / inline warning.
 */

import type {
  WorkflowNodeErrorHandling,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { hasErrorHandle, outputHandlesFor } from "./node-handles"

export interface ConnectionParams {
  source: string | null
  target: string | null
  sourceHandle?: string | null
  targetHandle?: string | null
}

export interface NodeShapeForValidation {
  id: string
  data: {
    kind: WorkflowNodeKind
    /** Present when the caller passes full React Flow nodes (the canvas
     * does); enables labeled-output-handle validation for v2 nodes. */
    typeVersion?: number
    params?: Record<string, unknown>
    /** Per-node error handling — enables error-handle gating. */
    errorHandling?: WorkflowNodeErrorHandling
  }
}

export interface ValidateConnectionOptions {
  /**
   * Workflow-level error policy. When provided, edges drawn from the
   * "error" handle are rejected unless the source node opted into
   * `onError: "errorBranch"` OR the workflow uses the legacy
   * `errorPolicy: "branch"`. Omitted → permissive (shape-only callers).
   */
  errorPolicy?: "stop" | "continue" | "branch"
}

export interface EdgeShapeForValidation {
  source: string
  target: string
  sourceHandle?: string | null
  targetHandle?: string | null
}

/**
 * `reasonKey` is a stable i18n key under `workflows.editor.connection.*`;
 * `reason` is the English fallback for non-UI callers (tests, logs).
 */
export type ValidationResult = { valid: true } | { valid: false; reason: string; reasonKey: string }

/** What the rules need to know about the graph around one connection. */
interface ConnectionGraph {
  node(id: string): NodeShapeForValidation | undefined
  /** Whether another edge already joins the same ports. */
  isJoined(params: ConnectionParams): boolean
}

/** Check a connection the user or an agent is about to add to the graph. */
export function validateConnection(
  params: ConnectionParams,
  nodes: NodeShapeForValidation[],
  edges: EdgeShapeForValidation[],
  options?: ValidateConnectionOptions
): ValidationResult {
  return checkConnection(
    params,
    {
      node: (id) => nodes.find((node) => node.id === id),
      isJoined: (connection) =>
        edges.some(
          (e) =>
            e.source === connection.source &&
            e.target === connection.target &&
            (e.sourceHandle ?? null) === (connection.sourceHandle ?? null) &&
            (e.targetHandle ?? null) === (connection.targetHandle ?? null)
        ),
    },
    options
  )
}

/**
 * Check edges that already are in the graph, against the same rules. Nodes and
 * ports are indexed once, so checking every edge costs one pass over the graph.
 */
export function createEdgeValidator(
  nodes: readonly NodeShapeForValidation[],
  edges: readonly EdgeShapeForValidation[],
  options?: ValidateConnectionOptions
): (edge: EdgeShapeForValidation) => ValidationResult {
  const nodeById = new Map<string, NodeShapeForValidation>()
  // The first node wins on a duplicated id, as it does for a new connection.
  for (const node of nodes) if (!nodeById.has(node.id)) nodeById.set(node.id, node)
  const portsOf = (edge: ConnectionParams) =>
    JSON.stringify([edge.source, edge.target, edge.sourceHandle ?? null, edge.targetHandle ?? null])
  const joined = new Map<string, number>()
  for (const edge of edges) {
    const ports = portsOf(edge)
    joined.set(ports, (joined.get(ports) ?? 0) + 1)
  }
  const graph: ConnectionGraph = {
    node: (id) => nodeById.get(id),
    isJoined: (edge) => (joined.get(portsOf(edge)) ?? 0) > 1,
  }
  return (edge) => checkConnection(edge, graph, options)
}

function checkConnection(
  params: ConnectionParams,
  graph: ConnectionGraph,
  options?: ValidateConnectionOptions
): ValidationResult {
  if (!params.source || !params.target) {
    return {
      valid: false,
      reason: "Connection must have both endpoints.",
      reasonKey: "missingEndpoint",
    }
  }
  if (params.source === params.target) {
    return { valid: false, reason: "Self-loops are not allowed.", reasonKey: "selfLoop" }
  }
  const source = graph.node(params.source)
  const target = graph.node(params.target)
  if (!source || !target) {
    return {
      valid: false,
      reason: "Endpoint node missing from the graph.",
      reasonKey: "endpointMissing",
    }
  }
  if (target.data.kind.startsWith("trigger.")) {
    return { valid: false, reason: "Triggers are sources only.", reasonKey: "triggerTarget" }
  }
  if (
    source.data.kind === "annotation.note" ||
    source.data.kind === "annotation.group" ||
    target.data.kind === "annotation.note" ||
    target.data.kind === "annotation.group"
  ) {
    return {
      valid: false,
      reason: "Annotations have no execution and cannot be connected.",
      reasonKey: "annotation",
    }
  }
  // Error-handle gating: the red "error" handle only carries edges when the
  // source node opted into errorBranch (or the workflow uses the legacy
  // branch policy). Enforced only when the caller passed options — shape-only
  // callers keep the permissive posture.
  if (params.sourceHandle === "error" && options) {
    const perNode = hasErrorHandle({
      kind: source.data.kind,
      errorHandling: source.data.errorHandling,
    })
    if (!perNode && options.errorPolicy !== "branch") {
      return {
        valid: false,
        reason: 'Enable "Route to error branch" in the node\'s error handling first.',
        reasonKey: "errorHandleDisabled",
      }
    }
  }

  // Labeled-output-handle integrity (branch/switch). Only enforceable when
  // the caller supplied the full node data (typeVersion + params) (the canvas always does); shape-
  // only callers skip this check, preserving the "allow over block" posture.
  if (typeof source.data.typeVersion === "number") {
    const handles = outputHandlesFor({
      kind: source.data.kind,
      params: source.data.params ?? {},
    })
    if (handles && params.sourceHandle !== "error") {
      if (params.sourceHandle === undefined || params.sourceHandle === null) {
        return {
          valid: false,
          reason: "Pick one of this node's output handles.",
          reasonKey: "handleRequired",
        }
      }
      if (!handles.some((h) => h.id === params.sourceHandle)) {
        return {
          valid: false,
          reason: "Unknown output handle on the source node.",
          reasonKey: "unknownHandle",
        }
      }
    }
  }
  if (graph.isJoined(params)) {
    return {
      valid: false,
      reason: "Duplicate edge — these nodes are already connected.",
      reasonKey: "duplicateEdge",
    }
  }
  return { valid: true }
}
