"use client"

/**
 * Workspace access requests, read from the server: the caller's own, or the
 * pending ones they may decide.
 */

import type { CollabAccessRequest } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useServerAnswer } from "./use-server-answer"

export type AccessRequestScope =
  { mine: true; workspaceId: string | null } | { mine: false; workspaceId: string | null }

export interface AccessRequestsView {
  /** `null` until the first answer for this scope. */
  requests: CollabAccessRequest[] | null
  /** What the last read was refused with. */
  error: unknown
  reload: () => void
}

/** `context` null asks nothing. */
export function useAccessRequests(
  context: CurrentCollabContext | null,
  { mine, workspaceId }: AccessRequestScope
): AccessRequestsView {
  const { value, error, reload } = useServerAnswer(
    context,
    JSON.stringify([mine, workspaceId]),
    ["access_request"],
    (current, signal) =>
      current.client.listAccessRequests(current.orgId, {
        ...(mine ? { mine } : { status: "pending" }),
        ...(workspaceId ? { workspaceId } : {}),
        signal,
      })
  )
  return { requests: value, error, reload }
}
