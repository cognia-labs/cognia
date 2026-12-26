/**
 * The companion pull of the Host's library folders, a `syncHandlers`
 * contribution of the workflow module. A mirrored workflow names the folder it
 * is filed in, and the library shows a folder's workflows only inside it, so
 * without this pull a paired client could not reach them.
 *
 * Folders written on this client travel back as `workflow_folder_upsert` and
 * `workflow_folder_delete` (`lib/workflow/remote/host-writes.ts`).
 */

import { getDb } from "@/lib/db/schema"
import { runSyncHandler } from "@/lib/sync/handlers/base"
import type { SyncCursor, SyncOutcome } from "@/lib/sync/types"
import type { Transport } from "@/lib/tauri/transport-types"
import type { WorkflowFolder } from "@/types/workflow/folder"

import { applyWithoutUnsentWrites } from "./workflows"

export function syncWorkflowFolders(
  transport: Transport,
  cursor: SyncCursor
): Promise<SyncOutcome> {
  return runSyncHandler<WorkflowFolder>(
    {
      table: "workflowFolders",
      getTable: () => getDb().workflowFolders,
      applyRows: applyWithoutUnsentWrites((rows) => getDb().workflowFolders.bulkPut(rows)),
    },
    transport,
    cursor
  )
}
