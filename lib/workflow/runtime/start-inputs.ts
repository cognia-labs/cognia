/**
 * Where a manually started run keeps its start inputs.
 *
 * Starters hand them over in two shapes. IM, a paired device, a scheduled task
 * and the editor pass the inputs as the payload. The API, apps and
 * `flow.subworkflow` pass `{ input, ... }`, with what they record about the run
 * beside it. The run row keeps the payload as it was handed over; the steps
 * read `$trigger.payload.<field>` either way.
 */

import type { TriggerEvent, VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { derivePublishedInterface } from "../definition/published-interface"
import { type SchemaValidation, validateAgainstJsonSchema } from "../nodes/ai/schema-validate"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** The start inputs a payload carries, in either shape. */
export function startInputsOf(payload: unknown, inputSchema?: Record<string, unknown>): unknown {
  if (!isRecord(payload) || !Object.hasOwn(payload, "input")) return payload
  // A start field can be named `input` too. Then the reading that fits the
  // declared schema is the right one.
  const fields = inputSchema?.properties
  if (isRecord(fields) && Object.hasOwn(fields, "input")) {
    const fits = (value: unknown) => validateAgainstJsonSchema(inputSchema, value).ok
    if (!fits(payload.input) && fits(payload)) return payload
  }
  return payload.input
}

export function validateStartInputs(
  payload: unknown,
  inputSchema?: Record<string, unknown>
): SchemaValidation {
  if (!inputSchema || !Object.keys(inputSchema).length) return { ok: true }
  return validateAgainstJsonSchema(inputSchema, startInputsOf(payload, inputSchema) ?? {})
}

/**
 * The trigger as the run's steps read it: every start input is a field of the
 * payload. `payload.input` stays for workflows that read `payload.input.<field>`.
 * An input wins over a starter's own entry of the same name, so code that needs
 * the starter's entry reads the run row or the lineage, never this payload.
 */
export function withStartInputs(trigger: TriggerEvent, workflow: VisualWorkflow): TriggerEvent {
  if (trigger.kind !== "trigger.manual" || !isRecord(trigger.payload)) return trigger
  const inputs = startInputsOf(trigger.payload, derivePublishedInterface(workflow).inputSchema)
  if (inputs === trigger.payload || !isRecord(inputs)) return trigger
  return { ...trigger, payload: { ...trigger.payload, ...inputs } }
}
