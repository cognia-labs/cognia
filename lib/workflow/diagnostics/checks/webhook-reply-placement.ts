/**
 * Webhook-reply placement check.
 *
 * A webhook trigger that leads to an `io.webhook.respond` step asks the receiver
 * to hold the inbound request open until the run replies. Only the Host that
 * received the request holds that connection, so such a run is always admitted
 * on the ingress Host (`dispatchPlacedWorkflowTrigger` overrides the Run Policy
 * for it). A pin to another Host can therefore never be honoured for those
 * runs; refusing it here is what keeps the setting from silently lying.
 *
 * `colocate` and `auto` stay allowed (auto resolves to the ingress Host for a
 * held request), and so does a pin to `local` or to this Host's own ref. The
 * check is an error, so the publish gate refuses it on publish and on rollback.
 */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { webhookReplyNodesOf } from "@/lib/workflow/definition/webhook-reply"
import { isLocalWorkflowHostRef } from "@/lib/workflow/runtime/local-host-ref"
import { makeDiagnostic } from "../diagnostic-id"
import type { Diagnostic } from "../types"

export function checkWebhookReplyPlacement(
  wf: VisualWorkflow,
  localHostRef?: string
): Diagnostic[] {
  const runOn = wf.settings?.runOn
  if (runOn?.mode !== "pinned" || isLocalWorkflowHostRef(runOn.ref, localHostRef)) return []
  const replyIds = new Set(
    wf.nodes.flatMap((node) => webhookReplyNodesOf(wf, node.id).map((reply) => reply.id))
  )
  return [...replyIds].map((nodeId) =>
    makeDiagnostic({
      severity: "error",
      code: "webhookReplyPinnedRemote",
      nodeId,
      messageParams: { ref: runOn.ref },
    })
  )
}
