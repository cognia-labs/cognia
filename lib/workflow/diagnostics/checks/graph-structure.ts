/**
 * Structural reachability check. Cycle / dangling / container checks live in
 * `lib/workflow/definition/validate.ts` (shared with the runtime); this adds
 * the editor-only "orphan / unreachable" warning that the runtime doesn't need
 * to block on: a run of the whole graph skips exactly these steps
 * (`definition/graph-scope.ts`).
 *
 * A node is an orphan when neither a trigger nor a `flow.catch`, which the
 * failure phase starts, leads to it. Skipped: annotations and loop-body
 * members, which are reached through their container. When the workflow has no
 * trigger at all we stay silent — the `missingTrigger` integrity warning
 * already covers that, and flagging every node as unreachable would just be
 * noise.
 */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { createGraphScope, reachableFrom, stepsOfFullRun } from "../../definition/graph-scope"
import { makeDiagnostic } from "../diagnostic-id"
import type { Diagnostic } from "../types"

export function checkReachability(wf: VisualWorkflow): Diagnostic[] {
  const scope = createGraphScope(wf.nodes)
  if (!scope.topLevel.some((node) => node.type.startsWith("trigger."))) return []

  const entered = stepsOfFullRun(wf, scope)
  const caught = reachableFrom(
    scope.topLevel.filter((node) => node.type === "flow.catch").map((node) => node.id),
    wf.edges
  )
  return scope.topLevel
    .filter((node) => !entered.has(node.id) && !caught.has(node.id))
    .map((node) => makeDiagnostic({ severity: "warning", code: "orphanNode", nodeId: node.id }))
}

/**
 * A `flow.join` INSIDE a loop body silently degrades its `joinPolicy` to
 * "all" at run time — the loop subgraph runner has its own readiness model
 * and honors neither "any" nor "race" (documented orchestrator limitation).
 * Warn at author time so the degradation is never a surprise.
 */
export function checkLoopBodyJoinPolicy(wf: VisualWorkflow): Diagnostic[] {
  const { loopOf } = createGraphScope(wf.nodes)
  const out: Diagnostic[] = []
  for (const node of wf.nodes) {
    if (node.type !== "flow.join") continue
    if (loopOf(node.id) === undefined) continue
    const policy = (node.data?.params as { joinPolicy?: unknown } | undefined)?.joinPolicy
    if (policy === "any" || policy === "race") {
      out.push(
        makeDiagnostic({
          severity: "warning",
          code: "joinPolicyInLoop",
          nodeId: node.id,
          field: "joinPolicy",
          messageParams: { policy },
        })
      )
    }
  }
  return out
}
