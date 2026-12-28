import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import type { SyncCursor, SyncOutcome } from "../types"
import { runSyncHandler } from "./base"

/**
 * Pull the Host's environments (ADR-0281). A paired device shows and picks from
 * them, and sends its edits back with `lib/workspace/environment-writes.ts`.
 */
export async function syncProjectEnvironments(
  transport: Transport,
  cursor: SyncCursor
): Promise<SyncOutcome> {
  const outcome = await runSyncHandler<ProjectEnvironment>(
    {
      table: "projectEnvironments",
      getTable: () => getDb().projectEnvironments,
      applyDeletes: deleteMirroredEnvironments,
      relatedTables: ["projectEnvironmentRuns"],
    },
    transport,
    cursor
  )
  // The Host's list is complete from here on. What this device made before
  // environments belonged to the Host exists nowhere else and can run nothing.
  if (outcome.ok && cursor.since === 0) {
    cursor.assertCurrent?.()
    const own = await getDb()
      .projectEnvironments.filter((row) => !("syncedFromHostAt" in row))
      .primaryKeys()
    await deleteMirroredEnvironments(own)
  }
  return outcome
}

async function deleteMirroredEnvironments(ids: string[]): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.projectEnvironments, db.projectEnvironmentRuns, async () => {
    await db.projectEnvironments.bulkDelete(ids)
    await db.projectEnvironmentRuns.where("environmentId").anyOf(ids).delete()
  })
}
