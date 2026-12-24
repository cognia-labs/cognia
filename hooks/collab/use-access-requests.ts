"use client"

/**
 * Workspace access requests, read from the server: the caller's own, or the
 * pending ones they may decide.
 */

import { useMemo } from "react"

import type { CollabAccessRequest, CollabAccessRequestPage } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useServerPages, type ServerPages } from "./use-server-pages"

export interface AccessRequestScope {
  mine: boolean
  workspaceId: string | null
}

export interface AccessRequestsView extends ServerPages<CollabAccessRequestPage> {
  /** `null` until the first answer for this scope. */
  requests: CollabAccessRequest[] | null
  /** All there are, shown or not. */
  total: number
}

/** `context` null asks nothing. */
export function useAccessRequests(
  context: CurrentCollabContext | null,
  { mine, workspaceId }: AccessRequestScope
): AccessRequestsView {
  const list = useServerPages<CollabAccessRequestPage>(context, {
    question: JSON.stringify(["access-requests", mine, workspaceId]),
    changedBy: ["access_request"],
    nextOf: (page) => page.nextCursor,
    ask: (current, page) =>
      current.client.listAccessRequests(current.orgId, {
        ...(mine ? { mine } : { status: "pending" }),
        ...(workspaceId ? { workspaceId } : {}),
        ...page,
      }),
  })
  const requests = useMemo(() => list.pages?.flatMap((page) => page.requests) ?? null, [list.pages])
  return { ...list, requests, total: list.pages?.at(-1)?.total ?? 0 }
}
