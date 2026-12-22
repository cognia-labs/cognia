"use client"

/**
 * Where a workspace stands on the collaboration server, from the mirror.
 *
 * Read by id in the current org, so the shared view and a local workspace with
 * the same id answer alike. `null` when the org has no such shared workspace;
 * `undefined` until the mirror was read.
 */

import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { sharedWorkspaceStateOf, type SharedWorkspaceState } from "@/lib/collab/shared-workspaces"
import { getCollabWorkspace } from "@/lib/db/collab-workspace-mirror"

export function useSharedWorkspaceState(
  orgId: string | null | undefined,
  workspaceId: string | null
): SharedWorkspaceState | null | undefined {
  return useClientLiveQuery<SharedWorkspaceState | null | undefined>(
    async () => {
      if (orgId === undefined) return undefined
      const row = orgId && workspaceId ? await getCollabWorkspace(orgId, workspaceId) : undefined
      return row ? sharedWorkspaceStateOf(row) : null
    },
    [orgId, workspaceId],
    undefined
  )
}
