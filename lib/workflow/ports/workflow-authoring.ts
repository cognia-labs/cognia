// The workflow module's implementation of the `workflow-authoring` port
// (`types/modules/ports/workflow-authoring.ts`, ADR-0250 §14).

import type { WorkflowAuthoringPort } from "@/types/modules/ports/workflow-authoring"
import { createAuthoredWorkflow } from "../remote/host-writes"

export const port: WorkflowAuthoringPort = {
  create: (draft) => createAuthoredWorkflow(draft),
}
