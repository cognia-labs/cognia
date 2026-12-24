// The `workflow-authoring` capability port (ADR-0250 §14): add a workflow the
// user authored to their library. The kernel calls it (a plan saved as a
// workflow); the workflow module (`lib/workflow/module.ts`) provides it,
// because where the workflow is written depends on whether this process owns
// the library or a paired Host does.

import type { WorkflowDraft } from "@/lib/db/workflows"

export interface WorkflowAuthoringPort {
  /** Create the workflow, on the Host too when it owns the library. */
  create(draft: WorkflowDraft): Promise<{ id: string }>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "workflow-authoring": WorkflowAuthoringPort
  }
}
