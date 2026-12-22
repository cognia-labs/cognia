"use client"

/** Access without an end that waits for the caller's decision, read from the server. */

import type { CollabAccessReviews } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useServerAnswer, type ServerAnswer } from "./use-server-answer"

/** `workspaceId` null is everything in the organization; `context` null asks nothing. */
export function useAccessReviews(
  context: CurrentCollabContext | null,
  workspaceId: string | null
): ServerAnswer<CollabAccessReviews> {
  return useServerAnswer(
    context,
    JSON.stringify(["reviews", workspaceId]),
    // A seat or a role changed takes an item off the list, or its reviewer.
    ["access_review", "membership", "workspace"],
    (current, signal) =>
      current.client.listAccessReviews(current.orgId, {
        ...(workspaceId ? { workspaceId } : {}),
        signal,
      })
  )
}
