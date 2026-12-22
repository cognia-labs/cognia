// The desktop pet's workflow node (ADR-0273 §10): `action.pet.deliver` leaves a
// message in the pet conversation under the workflow's name. Importing this
// file registers it; the workflow engine loads it through the pet's manifest.
//
// A refusal (no pet, do not disturb, the daily limit, a stopped source) is an
// answer, not a failure: the run goes on, and the output says why. A message
// nobody may receive now is not worth failing a run over.

import { getWorkflow } from "@/lib/db/workflows"
import type { ModuleWorkflowNodesModule } from "@/lib/modules/manifest-types"
import { nonRetryable } from "@/lib/workflow/nodes/shared/executor-support"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

registerNodeExecutor({
  kind: "action.pet.deliver",
  typeVersion: 1,
  // A second attempt would leave a second message.
  retryable: false,
  execute: async (ctx) => {
    const body = text(ctx.params.text)
    if (!body) throw nonRetryable("action.pet.deliver requires 'text'")
    const { deliver } = await import("./delivery/live")
    const workflow = await getWorkflow(ctx.workflowId)
    const title = text(ctx.params.title)
    const link = text(ctx.params.link)
    const result = await deliver({
      source: { kind: "workflow", id: ctx.workflowId, name: workflow?.name ?? ctx.workflowId },
      text: body,
      ...(title ? { title } : {}),
      ...(link ? { link } : {}),
    })
    return { output: { ...result } }
  },
})

export const workflowNodeKinds: ModuleWorkflowNodesModule["workflowNodeKinds"] = [
  "action.pet.deliver",
]
