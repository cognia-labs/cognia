import type {
  StepExecutionContext,
  StepExecutionResult,
} from "@cognia/plugin-contract/types/workflow/visual"

/**
 * The step of a trigger node: it hands the event on. A trigger's work is done
 * by its source before the run exists, so built-in and plugin triggers share it.
 */
export async function runTriggerPassthrough(
  ctx: StepExecutionContext
): Promise<StepExecutionResult> {
  return {
    output: {
      firedAt: ctx.trigger.originAt,
      payload: ctx.trigger.payload,
    },
  }
}
