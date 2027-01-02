/**
 * What a workflow is, as opposed to which row holds it, where the library files
 * it, and what this Host publishes and runs of it. Restoring a version,
 * importing a file and saving an editor all replace the first and leave the
 * rest alone, so they share this list.
 */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

export const WORKFLOW_CONTENT_FIELDS = [
  "name",
  "description",
  "icon",
  "complexity",
  "nodes",
  "edges",
  "settings",
  "credentials",
  "variables",
  "pinData",
  "staticData",
  "viewport",
] as const satisfies ReadonlyArray<keyof VisualWorkflow>

export type WorkflowContent = Pick<VisualWorkflow, (typeof WORKFLOW_CONTENT_FIELDS)[number]>

/**
 * The content of `source`, with every field named. One the source does not have
 * is `undefined`, so laying the result over a row clears what that row has there.
 */
export function workflowContentOf<T extends Partial<VisualWorkflow>>(
  source: T
): Pick<T & Partial<WorkflowContent>, keyof WorkflowContent> {
  return Object.fromEntries(
    WORKFLOW_CONTENT_FIELDS.map((field) => [field, source[field]])
  ) as unknown as Pick<T & Partial<WorkflowContent>, keyof WorkflowContent>
}
