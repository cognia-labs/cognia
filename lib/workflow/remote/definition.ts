/**
 * The part of a workflow its author writes, as it travels between a paired
 * client and the Host that owns the workflow.
 */

import { WORKFLOW_CONTENT_FIELDS } from "@/lib/workflow/definition/content"
import { workflowVersionDigest } from "@/lib/workflow/versioning/version-snapshot"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

/**
 * The definition fields an editor owns: what the workflow is, and where the
 * library files it. Identity, timestamps, the publication projection and
 * derivation markers are the Host's, and its writers ignore them anyway.
 */
const DEFINITION_FIELDS = [
  ...WORKFLOW_CONTENT_FIELDS,
  "tags",
  "isTemplate",
  "folderId",
] as const satisfies ReadonlyArray<keyof VisualWorkflow>

/**
 * The definition as the wire carries it. A field the editor cleared is sent as
 * `null` rather than left out: JSON drops `undefined`, and a missing key in a
 * patch means "keep the Host's value", which would resurrect a cleared
 * description or pin set on the Host.
 */
export function workflowDefinitionPayload(workflow: VisualWorkflow): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of DEFINITION_FIELDS) {
    const value = workflow[field]
    out[field] = value === undefined ? null : value
  }
  return out
}

/**
 * Names a definition by its content. A client and its Host each stamp
 * `updatedAt` from their own clock, so the content is the only revision the
 * two agree on.
 */
export function workflowDefinitionDigest(workflow: VisualWorkflow): string {
  return workflowFieldsDigest(workflow, DEFINITION_FIELDS)
}

/**
 * Names the content of some fields of a workflow, or of a patch that sets them.
 * A field that is missing reads the same as one that is cleared.
 */
export function workflowFieldsDigest(from: object, fields: readonly string[]): string {
  const values = from as Record<string, unknown>
  return workflowVersionDigest(
    Object.fromEntries(fields.map((field) => [field, values[field] ?? null]))
  )
}

/** Whether a patch on the wire is a save of the whole definition, not of some fields. */
export function isWholeDefinition(patch: object): boolean {
  return DEFINITION_FIELDS.every((field) => field in patch)
}
