/**
 * The callable input and output a workflow's own nodes declare.
 */

import type {
  VisualWorkflow,
  WorkflowInterface,
} from "@cognia/plugin-contract/types/workflow/visual"

export interface DeclaredInput {
  name: string
  title?: string
  description?: string
  /** JSON type; a nullable field gives the type it holds when it has a value. */
  type: string
  options?: unknown[]
  default?: unknown
  required: boolean
}

/** The inputs a schema declares, in its order. */
export function declaredInputs(schema: Record<string, unknown> | undefined): DeclaredInput[] {
  const fields = schema?.properties
  if (!fields || typeof fields !== "object") return []
  const required = Array.isArray(schema.required) ? schema.required : []
  return Object.entries(fields as Record<string, Record<string, unknown> | null>).map(
    ([name, field]) => {
      const type = Array.isArray(field?.type) ? field.type.find((t) => t !== "null") : field?.type
      return {
        name,
        ...(typeof field?.title === "string" ? { title: field.title } : {}),
        ...(typeof field?.description === "string" ? { description: field.description } : {}),
        type: typeof type === "string" ? type : "string",
        ...(Array.isArray(field?.enum) && field.enum.length > 0 ? { options: field.enum } : {}),
        ...(field?.default !== undefined ? { default: field.default } : {}),
        required: required.includes(name),
      }
    }
  )
}

/** The start inputs a library Run takes: the published version's, or an unpublished draft's. */
export function runInputSchema(
  workflow: Pick<VisualWorkflow, "nodes" | "interface" | "published">
): Record<string, unknown> | undefined {
  // Publishing projects the version's interface onto the row, which is all a
  // paired phone has of it; the draft's own nodes may have moved on.
  return workflow.published
    ? workflow.interface?.inputSchema
    : derivePublishedInterface(workflow).inputSchema
}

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
