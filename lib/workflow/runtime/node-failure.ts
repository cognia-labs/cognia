/**
 * What a run does with a failed step, and the edges a settled step follows:
 * one rule for the top level and for the body of a loop, so moving steps into a
 * loop does not change how their failures are handled.
 *
 * A node's `data.errorHandling.onError` wins over the workflow-level
 * `settings.errorPolicy`; absent (or "fail", or set on a kind that doesn't
 * support error handling) leaves the failure to the workflow's policy.
 *
 * Per-node "continue" RUNS downstream with an error-shaped output (n8n
 * behavior), the OPPOSITE of the workflow-level "continue", which skips the
 * failed node's downstream. Both are locked by orchestrator tests.
 */

import type {
  VisualWorkflow,
  WorkflowEdge,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { StepRouting } from "@/lib/durable/idempotency"
import { outputHandlesFor, supportsErrorHandling } from "@/lib/workflow/editor/node-handles"

/**
 * The error-shaped step output substituted for "continue" / "errorBranch"
 * so downstream expressions can read `$node['id'].failed` / `.error`, beside
 * what the failed step still had to say (`failedWithOutput`).
 */
export function buildErrorOutput(
  err: unknown
): Record<string, unknown> & { failed: true; error: string; errorType: string } {
  const { stepOutput } = (err ?? {}) as { stepOutput?: Record<string, unknown> }
  return {
    ...stepOutput,
    failed: true,
    error: err instanceof Error ? err.message : String(err),
    errorType: err instanceof Error ? err.name : "Error",
  }
}

export interface HandledFailure {
  /** Stands in for the step's output. */
  output: unknown
  routing: StepRouting
}

/**
 * How the graph handles a failed step, or `null` when the failure goes on to
 * whatever contains the step (the run, or the item of a loop).
 *
 * `itemPolicy` is set inside a loop whose author chose what a failed item does.
 * That choice is closer to the step than the workflow's "continue", which
 * would otherwise settle every failure before the loop sees one.
 */
export function handleNodeFailure(
  node: WorkflowNode,
  err: unknown,
  scope: {
    errorPolicy: VisualWorkflow["settings"]["errorPolicy"]
    hasErrorEdge: boolean
    itemPolicy?: boolean
  }
): HandledFailure | null {
  const handling = supportsErrorHandling(node.type) ? node.data.errorHandling : undefined
  if (handling?.onError === "continue") return { output: buildErrorOutput(err), routing: {} }
  if (handling?.onError === "defaultValue") return { output: handling.defaultValue, routing: {} }
  // Without an error edge there is no branch to take: never swallow the failure.
  if (scope.hasErrorEdge && (handling?.onError === "errorBranch" || scope.errorPolicy === "branch"))
    return { output: buildErrorOutput(err), routing: { route: "error" } }
  // Best-effort: drop what only this step feeds, keep what other steps reach.
  if (scope.errorPolicy === "continue" && !scope.itemPolicy)
    return { output: undefined, routing: { route: "halt" } }
  return null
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
