/**
 * Whether a run can be bounded to, or started at, one step.
 *
 * A step in a loop's body runs once per item, with that item's data. The
 * scheduler never sees it on its own, so a run asked for just that step would
 * end as a success in which nothing ran.
 */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { createGraphScope } from "@/lib/workflow/definition/graph-scope"

export const STEP_IN_LOOP_CODE = "step_in_loop"

export class StepInLoopError extends Error {
  readonly code = STEP_IN_LOOP_CODE

  constructor(
    readonly stepId: string,
    readonly loopId: string
  ) {
    super(`Step ${stepId} runs once per item of loop ${loopId}. Run the loop instead.`)
    this.name = "StepInLoopError"
  }
}

export function assertRunnableAlone(workflow: Pick<VisualWorkflow, "nodes">, stepId: string): void {
  const loopId = createGraphScope(workflow.nodes).loopOf(stepId)
  if (loopId !== undefined) throw new StepInLoopError(stepId, loopId)
}
