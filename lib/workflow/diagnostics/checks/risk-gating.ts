/**
 * A risky step in a workflow that starts on its own runs without asking anyone
 * when the workflow has no `riskGating` value: only new workflows are given
 * one, so a definition that is older, imported or made by a plugin may have
 * none (ADR-0070). The run is right to follow that. What is missing is that
 * the author was never told, so each such step says it until somebody decides.
 */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { createGraphScope, reachableFrom } from "@/lib/workflow/definition/graph-scope"
import { classifyNodeRisk } from "@/lib/workflow/runtime/node-risk"
import { makeDiagnostic } from "../diagnostic-id"
import type { Diagnostic } from "../types"

export function checkRiskGating(wf: VisualWorkflow): Diagnostic[] {
  if (wf.settings?.riskGating !== undefined) return []

  const enabled = wf.nodes.filter((node) => !node.data?.disabled)
  const scope = createGraphScope(wf.nodes)
  // What comes before a loop comes before every step in its body, which is
  // also how the risk gate looks for an approval.
  const edges = wf.nodes.reduce(
    (all, { id }) => {
      const loop = scope.loopOf(id)
      if (loop) all.push({ source: loop, target: id })
      return all
    },
    wf.edges.map(({ source, target }) => ({ source, target }))
  )
  const after = (matches: (type: string) => boolean) =>
    reachableFrom(
      enabled.filter((node) => matches(node.type)).map((node) => node.id),
      edges
    )
  const unattended = after((type) => type.startsWith("trigger.") && type !== "trigger.manual")
  const approved = after((type) => type === "action.approval.request")

  return enabled
    .filter(
      (node) =>
        unattended.has(node.id) && !approved.has(node.id) && classifyNodeRisk(node).tier !== "low"
    )
    .map((node) =>
      makeDiagnostic({ severity: "warning", code: "riskyStepUnasked", nodeId: node.id })
    )
}
