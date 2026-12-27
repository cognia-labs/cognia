import { httpCredentialIdsOf } from "@/lib/credentials/http-credential"
import { deleteHttpCredential } from "@/lib/credentials/http-credential-store"
import { getDb } from "@/lib/db/schema"
import { loggers } from "@cognia/logging"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

/**
 * Remove the keys the steps of a deleted workflow used. A duplicate refers
 * to the same key, so one that another workflow names stays. Best-effort: a
 * locked keyring must not undo the delete.
 */
export async function deleteUnusedHttpCredentials(
  deleted: Pick<VisualWorkflow, "id" | "credentials" | "nodes">
): Promise<void> {
  const ids = httpCredentialIdsOf(deleted)
  if (ids.length === 0) return
  try {
    const others = await getDb().workflows.where("id").notEqual(deleted.id).toArray()
    const used = new Set(others.flatMap(httpCredentialIdsOf))
    await Promise.all(ids.filter((id) => !used.has(id)).map(deleteHttpCredential))
  } catch (error) {
    loggers.store.warn("workflow delete: a key of a step could not be removed", {
      error: String(error),
    })
  }
}
