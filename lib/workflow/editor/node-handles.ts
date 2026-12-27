/**
 * Output-handle model for multi-output nodes (`flow.branch` / `flow.switch`)
 * — the single source of truth shared by:
 *
 *   • the node renderer (`components/workflow/editor/nodes/workflow-node.tsx`)
 *     — which handles to draw and how to label them;
 *   • the connection validator (`./connection-validator.ts`) — which
 *     `sourceHandle` values are legal on edges leaving the node;
 *   • the smart edge (`components/workflow/editor/edges/smart-edge.tsx`)
 *     — what chip to render on an edge given its `sourceHandle`.
 *
 * Handle IDS are stable routing keys (the executor's `decision` values):
 * "true"/"false" for branch, the case id for switch cases, "default" for the
 * switch fall-through. Display LABELS are separate — `kind` tells the
 * renderer which i18n string to use ("true"/"false"/"default"), while case
 * handles carry the author's case label verbatim.
 *
 * The error handle is intentionally NOT modeled here — it's a workflow-level
 * concern (`errorPolicy: "branch"`) layered on by the renderer for every
 * fallible node, orthogonal to the kind-specific decision handles.
 */

import type {
  WorkflowNodeErrorHandling,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"

export interface OutputHandleSpec {
  /** Stable handle id — used as the edge's `sourceHandle` and matched against
   * the executor's `decision`. */
  id: string
  /** Render intent: fixed kinds translate via i18n; `case` uses `label`. */
  kind:
    | "true"
    | "false"
    | "case"
    | "default"
    | "approved"
    | "rejected"
    | "timeout"
    | "ok"
    | "problems"
    | "restacked"
    | "conflict"
  /** Author-supplied display label (case handles only). */
  label?: string
}

export interface NodeShapeForHandles {
  kind: WorkflowNodeKind
  params: Record<string, unknown>
}

interface SwitchCaseShape {
  id?: unknown
  label?: unknown
  when?: unknown
}

/**
 * Decision handles for a node, or `null` when the node renders the classic
 * single unlabeled output handle (all v1 nodes, and every non-routing kind).
 */
export function outputHandlesFor(node: NodeShapeForHandles): OutputHandleSpec[] | null {
  // The approval gate routes via fixed decision handles from v1 — it has no
  // single-output legacy shape to stay compatible with (ADR 0061 P2).
  if (node.kind === "action.approval.request") {
    return [
      { id: "approved", kind: "approved" },
      { id: "rejected", kind: "rejected" },
    ]
  }
  if (node.kind === "action.humanInput.request") {
    const raw = node.params.actions
    const actions = Array.isArray(raw) ? raw : []
    return [
      ...actions.flatMap((action) => {
        if (!action || typeof action !== "object") return []
        const record = action as Record<string, unknown>
        const id = typeof record.id === "string" ? record.id.trim() : ""
        if (!id) return []
        return [
          {
            id,
            kind: "case" as const,
            label: typeof record.label === "string" ? record.label : id,
          },
        ]
      }),
      { id: "timeout", kind: "timeout" as const },
    ]
  }
  // Stack verdicts route from v1. The executors return a `decision`, and the
  // orchestrator skips every outgoing edge whose route key does not match it.
  // A gate must declare its handles here: a plainly-drawn edge out of a kind
  // without declared handles is followed whatever the verdict.
  if (node.kind === "action.stack.validate") {
    return [
      { id: "ok", kind: "ok" },
      { id: "problems", kind: "problems" },
    ]
  }
  if (node.kind === "action.stack.restack") {
    return [
      { id: "restacked", kind: "restacked" },
      { id: "conflict", kind: "conflict" },
    ]
  }
  if (node.kind === "flow.branch") {
    return [
      { id: "true", kind: "true" },
      { id: "false", kind: "false" },
    ]
  }
  if (node.kind === "flow.switch") {
    const raw = node.params.cases
    const cases: SwitchCaseShape[] = Array.isArray(raw) ? (raw as SwitchCaseShape[]) : []
    const handles: OutputHandleSpec[] = cases.map((c, i) => {
      const id = typeof c.id === "string" && c.id.trim() ? c.id : `case-${i}`
      const label = typeof c.label === "string" && c.label.trim() ? c.label : undefined
      return { id, kind: "case", label }
    })
    handles.push({ id: "default", kind: "default" })
    return handles
  }
  return null
}

/**
 * The route a stored output stands for. A pinned output, or one reused from an
 * earlier run, replaces an execution, so the run must leave the step the way
 * that execution did. Every kind that routes says in its output which way it
 * went; `undefined` when this output does not.
 */
export function decisionInOutput(node: NodeShapeForHandles, output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined
  const fields = output as Record<string, unknown>
  const named = (value: unknown) => (typeof value === "string" && value ? value : undefined)
  switch (node.kind) {
    case "action.humanInput.request":
      return named(fields.actionId)
    case "ai.classify":
      return named(fields.label)
    case "action.stack.validate":
      return typeof fields.ok === "boolean" ? (fields.ok ? "ok" : "problems") : undefined
    case "action.stack.restack":
      return typeof fields.restacked === "boolean"
        ? fields.restacked
          ? "restacked"
          : "conflict"
        : undefined
    case "action.editor.saveAll":
      return Array.isArray(fields.failed)
        ? fields.failed.length === 0
          ? "success"
          : "failure"
        : undefined
    default:
      return named(fields.decision)
  }
}

/**
 * The one supported `typeVersion` per built-in kind (1 unless listed). Each
 * built-in kind registers an executor at exactly this version, and
 * `validateWorkflow` refuses a node authored at any other.
 */
const DEFAULT_TYPE_VERSIONS: Partial<Record<WorkflowNodeKind, number>> = {
  "flow.branch": 2,
  "flow.switch": 2,
  "flow.loop": 2,
  "ai.prompt": 2,
  "annotation.group": 2,
}

export function defaultTypeVersionFor(kind: WorkflowNodeKind): number {
  return DEFAULT_TYPE_VERSIONS[kind] ?? 1
}

/**
 * Whether a kind may carry per-node error handling (retry / onError). The
 * fallible families — actions, AI, data, io, ocr, eval. Triggers never
 * "fail downstream", annotations don't execute, and flow-control nodes are
 * the routing fabric itself (their failure is a workflow bug, not a
 * runtime condition to route around).
 */
export function supportsErrorHandling(kind: WorkflowNodeKind | string): boolean {
  return (
    kind.startsWith("action.") ||
    kind.includes(".action.") ||
    kind.startsWith("ai.") ||
    kind.startsWith("data.") ||
    kind.startsWith("io.") ||
    kind.startsWith("ocr.") ||
    kind.startsWith("eval.")
  )
}

/**
 * Whether the node renders a dedicated "error" output handle — true only
 * when the author opted into `onError: "errorBranch"` on a kind that
 * supports error handling.
 */
export function hasErrorHandle(node: {
  kind: WorkflowNodeKind | string
  errorHandling?: WorkflowNodeErrorHandling
}): boolean {
  return supportsErrorHandling(node.kind) && node.errorHandling?.onError === "errorBranch"
}

/**
 * Decide which loop container a dropped node should re-parent into.
 * `intersecting` is the set of loop-container nodes overlapping the drop
 * (the canvas filters by node type); the SMALLEST one wins so a drop into a
 * nested container picks the innermost. The dragged node itself and its own
 * descendants are never valid targets (that would create a parent cycle).
 * Returns the chosen container id, or `null` to leave the node top-level.
 */
export function pickContainerTarget(
  droppedId: string,
  intersecting: Array<{ id: string; width?: number | null; height?: number | null }>,
  allNodes: Array<{ id: string; parentId?: string }>
): string | null {
  const parentOf = new Map(allNodes.map((n) => [n.id, n.parentId]))
  const isSelfOrDescendantOfDropped = (id: string): boolean => {
    let cur: string | undefined = id
    let hops = 0
    while (cur !== undefined && hops <= allNodes.length) {
      if (cur === droppedId) return true
      cur = parentOf.get(cur)
      hops += 1
    }
    return false
  }
  const candidates = intersecting.filter((n) => !isSelfOrDescendantOfDropped(n.id))
  if (candidates.length === 0) return null
  candidates.sort((a, b) => (a.width ?? 0) * (a.height ?? 0) - (b.width ?? 0) * (b.height ?? 0))
  return candidates[0].id
}
