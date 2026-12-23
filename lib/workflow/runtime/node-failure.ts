/**
 * Per-node failure semantics (Dify/n8n parity) and the edges a settled step
 * follows — pure resolution shared by the top-level orchestrator and the
 * loop-container subgraph.
 *
 * A node's `data.errorHandling.onError` wins over the workflow-level
 * `settings.errorPolicy`; absent (or "fail", or set on a kind that doesn't
 * support error handling) → `mode: null` and the caller keeps the legacy
 * workflow-level behavior unchanged.
 *
 * Semantics note: per-node "continue" RUNS downstream with an error-shaped
 * output (n8n behavior) — the OPPOSITE of the legacy workflow-level
 * "continue", which skips the failed node's downstream. Both are locked by
 * orchestrator tests.
 */

import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { outputHandlesFor, supportsErrorHandling } from "@/lib/workflow/editor/node-handles"

export interface NodeFailureResolution {
  /** null → defer to the legacy workflow-level errorPolicy handling. */
  mode: "continue" | "errorBranch" | "defaultValue" | null
  /** Only set for mode "defaultValue". */
  defaultValue?: unknown
}

export function resolveNodeFailure(node: WorkflowNode): NodeFailureResolution {
  const onError = node.data.errorHandling?.onError
  if (!onError || onError === "fail") return { mode: null }
  if (!supportsErrorHandling(node.type)) return { mode: null }
  if (onError === "defaultValue") {
    return { mode: "defaultValue", defaultValue: node.data.errorHandling?.defaultValue }
  }
  return { mode: onError }
}

/**
 * The error-shaped step output substituted for "continue" / "errorBranch"
 * so downstream expressions can read `$node['id'].failed` / `.error`.
 */
export function buildErrorOutput(err: unknown): {
  failed: true
  error: string
  errorType: string
} {
  return {
    failed: true,
    error: err instanceof Error ? err.message : String(err),
    errorType: err instanceof Error ? err.name : "Error",
  }
}

/**
 * An edge that carries a failure, marked by either the React Flow source
 * handle id or the edge's `data.kind`.
 */
export function isErrorEdge(edge: Pick<WorkflowEdge, "sourceHandle" | "data">): boolean {
  return edge.sourceHandle === "error" || edge.data?.kind === "error"
}

/**
 * Whether a completed step follows `edge` out of its node.
 *
 * A `route` replays a handled failure: `"error"` takes the error edges only,
 * `"halt"` none. Otherwise the step succeeded and its error edges are not
 * taken. A `decision` picks among keyed edges, by handle first: renaming the
 * label of a branch's edge must not re-route the run. An edge with neither key
 * comes from a kind that decides without declaring handles, such as
 * `ai.classify`, and is followed whatever was decided. From a kind that does
 * declare handles it only counts as "default".
 */
export function completionFollowsEdge(
  node: WorkflowNode,
  edge: WorkflowEdge,
  result: { decision?: string | string[]; route?: "error" | "halt" }
): boolean {
  if (result.route) return result.route === "error" && isErrorEdge(edge)
  const chosen = result.decision === undefined ? [] : [result.decision].flat()
  const key = edge.sourceHandle ?? edge.label
  if (chosen.length > 0 && key !== undefined && key !== null) return chosen.includes(key)
  if (isErrorEdge(edge)) return false
  return (
    chosen.length === 0 ||
    chosen.includes("default") ||
    outputHandlesFor({ kind: node.type, params: node.data.params }) === null
  )
}
