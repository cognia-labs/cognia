/**
 * A step that is set to wait at least as long as the whole run may take can
 * never see its wait through: the run's time limit stops it first. The two
 * numbers live in different places (the step, the workflow settings), so
 * nothing else tells the author.
 */

import type {
  VisualWorkflow,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { makeDiagnostic } from "../diagnostic-id"
import type { Diagnostic } from "../types"

const DEADLINE_KINDS: ReadonlySet<WorkflowNodeKind> = new Set([
  "flow.wait",
  "action.approval.request",
  "action.humanInput.request",
] as const)

export function checkWaitLimits(wf: VisualWorkflow): Diagnostic[] {
  const runLimitMs = wf.settings?.timeoutMs
  if (!runLimitMs) return []
  return wf.nodes.flatMap((node) => {
    if (!DEADLINE_KINDS.has(node.type as WorkflowNodeKind) || node.data?.disabled) return []
    const { mode, durationMs, timeoutMs } = (node.data?.params ?? {}) as Record<string, unknown>
    const field =
      node.type === "flow.wait" && (mode ?? "duration") === "duration" ? "durationMs" : "timeoutMs"
    const waitMs = field === "durationMs" ? durationMs : timeoutMs
    if (typeof waitMs !== "number" || waitMs < runLimitMs) return []
    return [
      makeDiagnostic({
        severity: "warning",
        code: "waitBeyondRunLimit",
        nodeId: node.id,
        field,
      }),
    ]
  })
}
