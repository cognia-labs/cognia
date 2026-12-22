/**
 * The access requests of every workspace this person belongs to, as one list
 * for the request centre (ADR-0262).
 *
 * The server answers per workspace and already decides who sees what: a
 * Maintainer gets everybody's requests there, anybody else only their own. A
 * workspace that could not be read is named, so a short list is never taken for
 * a complete one.
 */

import { filesLocationHref } from "@/lib/files-library/deep-link"
import { teamEntryKey, teamParentPath } from "@/lib/files-library/team-section"
import type { TeamFileAccessRequest } from "@/types/team-files"

import type { TeamFilesClient } from "./client"
import type { TeamWorkspace } from "./session"

export interface WorkspaceAccessRequest extends TeamFileAccessRequest {
  workspaceName: string
}

export interface AccessRequestOverview {
  /** Pending requests this person can decide, the longest waiting first. */
  toReview: WorkspaceAccessRequest[]
  /** What this person asked for, the newest first, decided ones included. */
  mine: WorkspaceAccessRequest[]
  /** Names of the workspaces whose requests could not be read. */
  unread: string[]
}

export async function loadAccessRequests(
  client: Pick<TeamFilesClient, "listAccessRequests">,
  userId: string,
  workspaces: readonly Pick<TeamWorkspace, "id" | "name" | "role">[]
): Promise<AccessRequestOverview> {
  const answers = await Promise.allSettled(
    workspaces.map((workspace) => client.listAccessRequests(workspace.id))
  )
  const overview: AccessRequestOverview = { toReview: [], mine: [], unread: [] }
  let failure: unknown
  answers.forEach((answer, index) => {
    const workspace = workspaces[index]!
    if (answer.status === "rejected") {
      failure ??= answer.reason
      overview.unread.push(workspace.name)
      return
    }
    for (const request of answer.value) {
      const row = { ...request, workspaceName: workspace.name }
      const own = request.requesterUserId === userId
      if (own) overview.mine.push(row)
      // Somebody else's request is only ever sent to a person who may decide it.
      if (request.status === "pending" && (workspace.role === "maintainer" || !own)) {
        overview.toReview.push(row)
      }
    }
  })
  // Nothing at all could be read: that is a failed read, not an empty list.
  if (workspaces.length > 0 && overview.unread.length === workspaces.length) throw failure
  overview.toReview.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  overview.mine.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
  return overview
}

/** Where the asked-for file or folder is, or null once it no longer has a path. */
export function accessRequestHref(request: TeamFileAccessRequest): string | null {
  const { workspaceId, resourceKind, resourceId, resourcePath } = request
  if (!resourcePath) return null
  return resourceKind === "folder"
    ? filesLocationHref({ section: { kind: "team", workspaceId, path: resourcePath } })
    : filesLocationHref({
        section: { kind: "team", workspaceId, path: teamParentPath(resourcePath) },
        item: teamEntryKey(workspaceId, resourceId),
      })
}
