/**
 * Whether a webhook trigger's caller waits for a reply the run writes.
 *
 * Judged per trigger: one workflow may answer the callers of one webhook from a
 * reply step and only acknowledge those of another. The registration, the
 * publish check and the trigger form all ask here, and the run's placement
 * follows from the registration (`webhookHoldsResponse`).
 */

import type {
  VisualWorkflow,
  WorkflowEdge,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import { createGraphScope, reachableFrom } from "./graph-scope"

type Graph = Pick<VisualWorkflow, "nodes" | "edges">

/**
 * How long the receiver waits for a run to be accepted before it asks the
 * sender to retry. The same as `ADMISSION_TIMEOUT_MS` in `webhook_router.rs`.
 */
export const WEBHOOK_ADMISSION_WAIT_MS = 10_000

/** Bounds of a webhook trigger's `responseTimeoutMs`; the receiver has the same. */
export const WEBHOOK_REPLY_WAIT_MS = Object.freeze({
  min: 1_000,
  max: 300_000,
  default: 25_000,
})

/** From each loop to the steps its body starts with: those no body step leads to. */
function edgesIntoBodies(graph: Graph): Pick<WorkflowEdge, "source" | "target">[] {
  const scope = createGraphScope(graph.nodes)
  return graph.nodes
    .filter((node) => node.type === "flow.loop")
    .flatMap((loop) => {
      const body = new Set(scope.bodyOf(loop.id).map((step) => step.id))
      const led = new Set(
        graph.edges.filter((edge) => body.has(edge.source)).map((edge) => edge.target)
      )
      return [...body].filter((id) => !led.has(id)).map((target) => ({ source: loop.id, target }))
    })
}

/**
 * The enabled `io.webhook.respond` steps a run that enters at `triggerId` can
 * reach over enabled steps, the bodies of the loops it runs included.
 */
export function webhookReplyNodesOf(graph: Graph, triggerId: string): WorkflowNode[] {
  const enabled = new Map(
    graph.nodes.filter((node) => !node.data.disabled).map((node) => [node.id, node])
  )
  if (enabled.get(triggerId)?.type !== "trigger.webhook") return []
  const reached = reachableFrom(
    [triggerId],
    [...graph.edges, ...edgesIntoBodies(graph)].filter(
      (edge) => enabled.has(edge.source) && enabled.has(edge.target)
    )
  )
  return [...enabled.values()].filter(
    (node) => node.type === "io.webhook.respond" && reached.has(node.id)
  )
}

/** Whether requests to this webhook trigger are held open for a run's reply. */
export function webhookAwaitsReply(graph: Graph, triggerId: string): boolean {
  return webhookReplyNodesOf(graph, triggerId).length > 0
}
