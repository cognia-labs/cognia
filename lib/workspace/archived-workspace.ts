/**
 * What an archived workspace means for background work.
 *
 * Archiving a workspace hides it from every picker AND stops it starting new
 * background runs: its scheduled tasks, the bots installed in it and the IM
 * auto-replies of its conversations. Work already running finishes, and its
 * conversations stay readable. Restoring the workspace is all it takes to let
 * them run again: nothing is paused or rewritten, each entry point asks here
 * when a run would start.
 *
 * Read from Dexie rather than `useProjectStore`: the headless Node backend and a
 * timer firing before the renderer hydrates have no store to read.
 */

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { getDb } from "@/lib/db/schema"

/** The refusal code a run records when its workspace is archived. */
export const WORKSPACE_ARCHIVED_CODE = "workspace_archived"

export interface ArchivedWorkspace {
  id: string
  name: string
}

/** Whether a workspace row is archived. */
export function isArchivedWorkspace(project: Pick<Project, "isArchived"> | null | undefined) {
  return project?.isArchived === true
}

/**
 * The first of `projectIds` that names an archived workspace, or `null` when
 * none does. Ids that are empty or name no workspace are skipped: a missing
 * workspace is its own refusal, decided where the run resolves it.
 */
export async function findArchivedWorkspace(
  projectIds: Iterable<string | null | undefined>
): Promise<ArchivedWorkspace | null> {
  const ids = [...new Set([...projectIds].filter((id): id is string => Boolean(id)))]
  if (ids.length === 0) return null
  const rows = await getDb().projects.bulkGet(ids)
  const archived = rows.find((row) => isArchivedWorkspace(row))
  return archived ? { id: archived.id, name: archived.name } : null
}

/** The reason a refused run records: names the workspace and the way out. */
export function archivedWorkspaceRunMessage(workspace: ArchivedWorkspace): string {
  return `The workspace "${workspace.name}" is archived. Restore the workspace to run this.`
}
