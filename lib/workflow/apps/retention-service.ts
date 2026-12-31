import { captureDatabaseScope, getDb, type CogniaDB } from "@/lib/db/schema"
import { pruneExpiredSharedLinks } from "@/lib/db/shared-links"
import { pruneExpiredWorkflowConversations } from "@/lib/db/workflow-conversations"
import { pruneExpiredHumanInputFiles } from "@/lib/db/workflow-human-input-files"
import { pruneExpiredHumanInputSensitiveValues } from "@/lib/db/workflow-human-input"
import { pruneExpiredWorkflowWaitEvents } from "@/lib/db/workflow-waitpoints"
import { pruneWorkflowKnowledgeArtifacts } from "@/lib/workflow/knowledge/artifacts"
import { pruneExpiredWorkflowFeedback } from "@/lib/workflow/quality/quality-service"
import { pruneExpiredWorkflowBatches } from "./batch-service"
import { pruneWorkflowBlobs } from "@/lib/workflow/blobs/store"

/** Runs every row-expiry policy owned by the published Workflow App surface. */
export async function pruneExpiredWorkflowAppData(
  now = Date.now(),
  scope: { db: CogniaDB; assertActive(): void } = {
    db: getDb(),
    assertActive: captureDatabaseScope().assertActive,
  }
): Promise<number> {
  const { db } = scope
  // Shared links bind the open database themselves, which is `db` only here.
  scope.assertActive()
  const removed = await Promise.all([
    pruneExpiredSharedLinks(now),
    pruneExpiredWorkflowConversations(now, db),
    pruneExpiredWorkflowBatches(now, db),
    pruneExpiredHumanInputFiles(now, db),
    pruneExpiredHumanInputSensitiveValues(now, db),
    pruneExpiredWorkflowWaitEvents(now, db),
    pruneWorkflowKnowledgeArtifacts(now, db),
    pruneExpiredWorkflowFeedback(now, db),
    pruneWorkflowBlobs(now, db),
  ])
  return removed.reduce((total, count) => total + count, 0)
}
