/**
 * Access requests across every workspace of the organization, a page at a time,
 * for the request centre (ADR-0262).
 *
 * The server decides who sees what: a person's own requests, or those of the
 * workspaces they maintain. One that only answers a workspace at a time is
 * asked for each, all on one page; a workspace that could not be read is then
 * named, so a short list is never taken for a complete one.
 */

import { filesLocationHref } from "@/lib/files-library/deep-link"
import { teamEntryKey, teamParentPath } from "@/lib/files-library/team-section"
import type { TeamFileAccessRequest } from "@/types/team-files"

import type { TeamFilesClient } from "./client"
import type { TeamWorkspace } from "./session"

export interface WorkspaceAccessRequest extends TeamFileAccessRequest {
  workspaceName: string
}

/** Somebody's own requests, or the undecided ones of the workspaces they maintain. */
export type AccessRequestList = "mine" | "review"

export interface AccessRequestPage {
  /** Own requests newest first, those to review longest waiting first. */
  requests: WorkspaceAccessRequest[]
  /** On every page together. */
  total: number
  nextCursor: string | null
  /** Names of the workspaces whose requests could not be read. */
  unread: string[]
}

export async function readAccessRequests(
  client: Pick<TeamFilesClient, "listOrgAccessRequests" | "listAccessRequests">,
  input: {
    list: AccessRequestList
    userId: string
    /** Asked for only when the server has no list across workspaces. */
    workspaces: () => Promise<readonly Pick<TeamWorkspace, "id" | "name" | "role">[]>
    cursor?: string
    signal?: AbortSignal
  }
): Promise<AccessRequestPage> {
  const page = await client.listOrgAccessRequests({
    ...(input.list === "mine" ? { mine: true } : { status: "pending" }),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  if (!page) return readEachWorkspace(client, input.list, input.userId, await input.workspaces())
  return {
    ...page,
    requests: page.requests.map((request) => ({
      ...request,
      workspaceName: request.workspaceName ?? request.workspaceId,
    })),
    unread: [],
  }
}

async function readEachWorkspace(
  client: Pick<TeamFilesClient, "listAccessRequests">,
  list: AccessRequestList,
  userId: string,
  workspaces: readonly Pick<TeamWorkspace, "id" | "name" | "role">[]
): Promise<AccessRequestPage> {
  const answers = await Promise.allSettled(
    workspaces.map((workspace) => client.listAccessRequests(workspace.id))
  )
  const requests: WorkspaceAccessRequest[] = []
  const unread: string[] = []
  let failure: unknown
  answers.forEach((answer, index) => {
    const workspace = workspaces[index]!
    if (answer.status === "rejected") {
      failure ??= answer.reason
      unread.push(workspace.name)
      return
    }
    for (const request of answer.value) {
      const own = request.requesterUserId === userId
      // Somebody else's request is only ever sent to a person who may decide it.
      const listed =
        list === "mine"
          ? own
          : request.status === "pending" && (workspace.role === "maintainer" || !own)
      if (listed) requests.push({ ...request, workspaceName: workspace.name })
    }
  })
  // Nothing at all could be read: that is a failed read, not an empty list.
  if (workspaces.length > 0 && unread.length === workspaces.length) throw failure
  const newestFirst = list === "mine" ? -1 : 1
  requests.sort((a, b) => newestFirst * (a.createdAt - b.createdAt) || a.id.localeCompare(b.id))
  return { requests, total: requests.length, nextCursor: null, unread }
}

/** Where the asked-for file or folder is, or null when it is in the Trash or gone for good. */
export function accessRequestHref(request: TeamFileAccessRequest): string | null {
  const { workspaceId, resourceKind, resourceId, resourcePath } = request
  if (!resourcePath || request.resourceTrashed) return null
  return resourceKind === "folder"
    ? filesLocationHref({ section: { kind: "team", workspaceId, path: resourcePath } })
    : filesLocationHref({
        section: { kind: "team", workspaceId, path: teamParentPath(resourcePath) },
        item: teamEntryKey(workspaceId, resourceId),
      })
}
