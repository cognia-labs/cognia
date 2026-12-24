// The templates module's implementation of the `workflow-from-template` port
// (`types/modules/ports/workflow-from-template.ts`, ADR-0250 §14).

import type { WorkflowFromTemplatePort } from "@/types/modules/ports/workflow-from-template"
import { getTemplateRuntime } from "../runtime"

export const port: WorkflowFromTemplatePort = {
  async create(definition, platform) {
    const { service } = getTemplateRuntime()
    const plan = await service.preflight({
      definitionId: definition.id,
      ...(definition.version ? { version: definition.version } : {}),
      platform,
      bindings: {},
    })
    if (plan.status !== "ready") return null
    const { resources } = await service.instantiate({ plan, confirmed: false })
    const workflow = resources.find((resource) => resource.domain === "workflow")
    if (!workflow) throw new Error(`Template ${definition.id} created no workflow`)
    return workflow.id
  },
}
