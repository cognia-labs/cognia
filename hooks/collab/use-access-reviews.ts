"use client"

/** Access without an end that waits for the caller's decision, read from the server. */

import type { CollabAccessReviews } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useServerPages, type ServerPages } from "./use-server-pages"

/** `workspaceId` null is everything in the organization; `context` null asks nothing. */
export function useAccessReviews(
  context: CurrentCollabContext | null,
  workspaceId: string | null
): ServerPages<CollabAccessReviews> {
  return useServerPages<CollabAccessReviews>(context, {
    question: JSON.stringify(["reviews", workspaceId]),
    // A seat or a role changed takes an item off the list, or its reviewer.
    changedBy: ["access_review", "membership", "workspace"],
    nextOf: (page) => page.nextCursor,
    ask: (current, page) =>
      current.client.listAccessReviews(current.orgId, {
        ...(workspaceId ? { workspaceId } : {}),
        ...page,
      }),
  })
}
