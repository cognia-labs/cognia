/**
 * Follow a shared room to the workspace the server says it is in.
 *
 * The server decides where a shared conversation lives, so a local move is
 * refused (`planSessionMove`) and this is the only writer that changes a shared
 * conversation's workspace. It changes everything a local move changes: the
 * row, its execution context, its folder and the rows the conversation owns.
 * Writing `projectId` on the session row alone left a conversation in one
 * workspace, its messages in another and its turns running in the first one's
 * directory.
 */

import { sessionContextInWorkspace } from "@/lib/chat/move-session-workspace"
import { restampSessionOwnedRows, sessionOwnedRowTables } from "@/lib/db/project-scope"
import { getDb } from "@/lib/db/schema"
import { stampOrganizationalWrite } from "@/lib/db/session-row-stamps"
import { getExecutionBroker } from "@/lib/execution/broker"
import { hasActiveRemovalLease } from "@/lib/workspace/workspace-removal"
import { isWorkspaceBeingRemoved } from "@/lib/workspace/workspace-removal-fence"

export type SharedRelocation =
  | "in-place"
  | "moved"
  /** A turn runs, or the old workspace is being removed: ask again later. */
  | "postponed"

/** Move the local conversation of a shared room to `workspaceId`, if it is elsewhere. */
export async function relocateSharedProjection(
  localSessionId: string,
  workspaceId: string
): Promise<SharedRelocation> {
  const db = getDb()
  const now = Date.now()
  let previousProjectId: string | undefined
  const outcome = await db.transaction(
    "rw",
    [db.sessions, db.projects, db.sessionFolders, ...sessionOwnedRowTables(db)],
    async (): Promise<SharedRelocation> => {
      const session = await db.sessions.get(localSessionId)
      if (!session) return "in-place"
      const contextProjectId = session.executionContext?.projectId
      if (
        session.projectId === workspaceId &&
        (contextProjectId === undefined || contextProjectId === workspaceId)
      )
        return "in-place"
      // The running turn holds a lease on the old workspace's directories.
      if (getExecutionBroker().hasActiveSession(localSessionId)) return "postponed"
      const source = session.projectId ? await db.projects.get(session.projectId) : undefined
      if (
        session.projectId &&
        (isWorkspaceBeingRemoved(session.projectId) || hasActiveRemovalLease(source, now))
      )
        return "postponed"
      const target = await db.projects.get(workspaceId)
      const folder = session.folderId ? await db.sessionFolders.get(session.folderId) : undefined
      await db.sessions
        .where("id")
        .equals(localSessionId)
        .modify((row) => {
          row.projectId = workspaceId
          if (row.executionContext) {
            // Without a local workspace of that id there is no directory to
            // rebuild against. The next turn builds the context, as it does for
            // a room this device never ran.
            if (target) row.executionContext = sessionContextInWorkspace(session, target, now)
            else if (row.executionContext.workspaceBinding?.kind === "ssh")
              row.executionContext = { ...row.executionContext, projectId: workspaceId }
            else delete row.executionContext
          }
          if (folder?.projectId && folder.projectId !== workspaceId) delete row.folderId
          stampOrganizationalWrite(row, now)
        })
      await restampSessionOwnedRows(localSessionId, workspaceId, now, db)
      previousProjectId = session.projectId
      return "moved"
    }
  )
  if (outcome !== "moved") return outcome
  const { relinkMovedSessionRoster } = await import("@/lib/sync/host-state-session-move")
  await relinkMovedSessionRoster(localSessionId, previousProjectId, workspaceId)
  return outcome
}
