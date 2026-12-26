/**
 * What the workflow module contributes to companion sync (ADR-0250 §14
 * `syncHandlers`): the pulls of the workflow definitions and of the folders
 * they are filed in, which hold back rows a paired client's queued edit has
 * not reached the Host with yet.
 */

import type { ModuleSyncHandlersModule } from "@/lib/modules/manifest-types"

import { syncWorkflowFolders } from "./workflow-folders"
import { syncWorkflows } from "./workflows"

export const syncHandlers: ModuleSyncHandlersModule["syncHandlers"] = {
  workflows: { pull: syncWorkflows },
  workflowFolders: { pull: syncWorkflowFolders },
}
