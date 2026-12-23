/**
 * The callable input and output a workflow's own nodes declare.
 */

import type {
  VisualWorkflow,
  WorkflowInterface,
} from "@cognia/plugin-contract/types/workflow/visual"

/** Scan the canvas for its declared callable input/output schemas. */
export function derivePublishedInterface(
  workflow: Pick<VisualWorkflow, "nodes">
): WorkflowInterface {
  let inputSchema: Record<string, unknown> | undefined
  let outputSchema: Record<string, unknown> | undefined
  const hasProps = (schema: unknown): schema is Record<string, unknown> =>
    Boolean(schema) && typeof schema === "object" && Object.keys(schema as object).length > 0

  for (const node of workflow.nodes) {
    const params = (node.data?.params ?? {}) as Record<string, unknown>
    if (node.type === "trigger.manual" && hasProps(params.inputSchema)) {
      inputSchema = params.inputSchema
    }
    if (node.type === "io.output" && hasProps(params.outputSchema)) {
      outputSchema = params.outputSchema
    }
  }

  return {
    ...(inputSchema ? { inputSchema } : {}),
    ...(outputSchema ? { outputSchema } : {}),
  }
}
