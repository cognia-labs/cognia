/** What every surface that offers to run a past run again has to know about it. */

import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowEnvironment } from "@cognia/plugin-contract/types/workflow/deployment"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"

/**
 * Why a run cannot be run again here, or `undefined` when it can.
 *
 * `onHost`: this device shows a copy of the paired Host's run. A run again is a
 * new formal invocation, which this device would admit against its own tables.
 * `draft`: nothing was published that the run could be repeated from.
 */
export function runAgainBlock(
  run: Pick<WorkflowRunRow, "executionBinding">
): "onHost" | "draft" | undefined {
  if (workflowWriteAuthority() === "host") return "onHost"
  return run.executionBinding ? undefined : "draft"
}

/** The environment a run belongs to, and every run again of it. */
export function runEnvironment(run: Pick<WorkflowRunRow, "executionBinding">): WorkflowEnvironment {
  return run.executionBinding?.environment ?? "production"
}
