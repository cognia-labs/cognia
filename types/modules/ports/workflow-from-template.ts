// The `workflow-from-template` capability port (ADR-0250 §14): create a
// workflow from a template in the catalog. The workflow editor and the
// workflow settings call it; the templates module (`lib/templates/module.ts`)
// provides it, because templates builds on workflows and not the reverse.

import type {
  TemplateDefinitionEnvelope,
  TemplatePlatform,
} from "@cognia/plugin-contract/lib/templates/contracts"

export interface WorkflowFromTemplatePort {
  /**
   * Create a workflow from this exact definition and return its id. Null when
   * the template needs input or a decision first, which the template library
   * asks for.
   */
  create(
    definition: Pick<TemplateDefinitionEnvelope, "id" | "version">,
    platform: TemplatePlatform
  ): Promise<string | null>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "workflow-from-template": WorkflowFromTemplatePort
  }
}
