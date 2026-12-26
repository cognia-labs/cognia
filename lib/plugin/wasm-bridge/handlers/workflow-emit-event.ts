/**
 * `workflow.emit-event` and `workflow.emit-trigger-event`: hand one trigger
 * event to the workflow runtime. The two guest functions are one bridge
 * operation; the second also names its trigger node and the event.
 *
 * `dispatchPluginTrigger` never throws: every failure mode comes back as
 * `{ accepted: false, reason }`. That makes the success condition explicit
 * and easy to get wrong — a naive `await` followed by `return` would report
 * "delivered" for a muted trigger, an unpublished workflow, or an ambiguous
 * node. Only `accepted === true` is success here.
 */

import type { PluginTriggerEmitResult } from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import { dispatchPluginTrigger } from "@/lib/plugin/bridge/plugin-trigger-dispatch"

import { WasmBridgeError } from "../errors"
import { MAX_PAYLOAD_BYTES, serializedByteLength } from "../protocol"

export type WorkflowEmitEventResult = Extract<PluginTriggerEmitResult, { accepted: true }>

export async function workflowEmitEvent(
  pluginId: string,
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<WorkflowEmitEventResult> {
  const workflowId = payload.workflowId
  const kind = payload.kind
  if (typeof workflowId !== "string" || workflowId.trim() === "") {
    throw new WasmBridgeError(
      "INVALID_REQUEST",
      "workflow.emit-event: `workflowId` must be a non-empty string"
    )
  }
  if (typeof kind !== "string" || kind.trim() === "") {
    throw new WasmBridgeError(
      "INVALID_REQUEST",
      "workflow.emit-event: `kind` must be a non-empty string"
    )
  }
  const triggerId = typeof payload.triggerId === "string" ? payload.triggerId : undefined
  const eventId = typeof payload.eventId === "string" ? payload.eventId : undefined

  const bytes = serializedByteLength(payload)
  if (bytes === null) {
    throw new WasmBridgeError("INVALID_REQUEST", "workflow.emit-event: payload is not serializable")
  }
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw new WasmBridgeError(
      "PAYLOAD_TOO_LARGE",
      `workflow.emit-event: payload is ${bytes} bytes, over the ${MAX_PAYLOAD_BYTES} byte limit`
    )
  }

  const result = await dispatchPluginTrigger({
    pluginId,
    workflowId,
    kind,
    payload: payload.payload,
    triggerId,
    eventId,
  })

  if (!result.accepted) {
    // The reasons go into the message rather than becoming separate codes:
    // they are all "the runtime declined", and a guest that wants to
    // distinguish them can read the text without us growing the stable code
    // vocabulary for one caller.
    throw new WasmBridgeError(
      "WORKFLOW_REJECTED",
      `workflow.emit-event: ${result.reason} (${kind})`
    )
  }

  if (signal.aborted) {
    // The event did land, but nobody is listening for the answer any more.
    // Surfacing the abort keeps the settle path honest; the registry drops it.
    throw new WasmBridgeError("CANCELLED", "workflow.emit-event: cancelled after dispatch")
  }

  return result
}
