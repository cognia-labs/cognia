"use client"

/**
 * One list of the team files request centre, live: the requests this person
 * made, or those waiting for them, as deep as they have looked.
 */

import { useMemo } from "react"

import { useServerPages, type ServerPages } from "@/hooks/collab/use-server-pages"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import {
  readAccessRequests,
  type AccessRequestList,
  type AccessRequestPage,
  type WorkspaceAccessRequest,
} from "@/lib/team-files/access-requests"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import { loadTeamWorkspaces, teamFilesSessionFor } from "@/lib/team-files/session"

import type { ServerRead } from "./use-server-read"

export interface AccessRequestsView
  extends
    ServerRead<WorkspaceAccessRequest[]>,
    Pick<ServerPages<AccessRequestPage>, "hasMore" | "loadingMore" | "loadMore"> {
  /** All there are, shown or not. */
  total: number
  /** Workspaces whose requests are missing from the list. */
  unread: readonly string[]
  /** The last "load more" failed: its `files.errors.*` code. */
  moreError: string | undefined
}

const NONE: readonly string[] = []

/** `context` null asks nothing. */
export function useAccessRequests(
  context: CurrentCollabContext | null | undefined,
  list: AccessRequestList
): AccessRequestsView {
  const pages = useServerPages<AccessRequestPage>(context ?? null, {
    question: JSON.stringify(["team-file-access-requests", list]),
    changedBy: [],
    nextOf: (page) => page.nextCursor,
    ask: (current, page) =>
      readAccessRequests(teamFilesSessionFor(current).client, {
        list,
        userId: current.userId,
        workspaces: () => loadTeamWorkspaces(current),
        ...page,
      }),
  })
  const value = useMemo(() => pages.pages?.flatMap((page) => page.requests), [pages.pages])
  const settled = value !== undefined || Boolean(pages.error)
  return {
    value,
    loadedAt: pages.readAt ?? undefined,
    pending: Boolean(context) && !settled,
    settled,
    error: pages.error ? teamFilesErrorCode(pages.error) : undefined,
    reload: pages.reload,
    hasMore: pages.hasMore,
    loadingMore: pages.loadingMore,
    loadMore: pages.loadMore,
    moreError: pages.moreError ? teamFilesErrorCode(pages.moreError) : undefined,
    total: pages.pages?.at(-1)?.total ?? 0,
    unread: pages.pages?.at(-1)?.unread ?? NONE,
  }
}
