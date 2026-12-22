"use client"

/**
 * The shared workspaces ⌘K can open, with what tells two of them apart: the
 * org they are in and this person's role there. Same list as the switcher's
 * "Shared with you" group (`useSharedWorkspaces`): workspaces of the current
 * collaboration org that have no folder on this device.
 *
 * The labels are read from the local mirrors. One that has not been pulled yet
 * is left out rather than holding the row back.
 */

import { useMemo } from "react"

import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { useSharedWorkspaces } from "@/hooks/collab/use-shared-workspaces"
import { getOrg, listWorkspacesForUser } from "@/lib/db/identity"
import type { SharedWorkspaceResult } from "@/lib/global-search/types"
import { readCollabSelf } from "@/lib/issues/collab-actor"
import type { WorkspaceRole } from "@/types/identity"

const NONE: SharedWorkspaceResult[] = []

interface Standing {
  orgId: string
  orgName?: string
  roles: ReadonlyMap<string, WorkspaceRole>
}

export interface UseSharedWorkspaceResultsDeps {
  readOrgId?: () => Promise<string | null>
  readSelf?: () => Promise<{ userId: string } | null>
}

export function useSharedWorkspaceResults(
  deps: UseSharedWorkspaceResultsDeps = {}
): SharedWorkspaceResult[] {
  const { readOrgId, readSelf = readCollabSelf } = deps
  const entries = useSharedWorkspaces(readOrgId ? { readOrgId } : {})
  // One org at a time: the list is the current org's.
  const orgId = entries[0]?.orgId
  const standing = useClientLiveQuery<Standing | null>(
    async () => {
      if (!orgId) return null
      const [org, self] = await Promise.all([getOrg(orgId), readSelf()])
      const seats = self ? await listWorkspacesForUser(self.userId, orgId) : []
      return {
        orgId,
        ...(org?.displayName ? { orgName: org.displayName } : {}),
        roles: new Map(seats.map((seat) => [seat.workspaceId, seat.role])),
      }
    },
    [orgId, readSelf],
    null
  )
  return useMemo(() => {
    if (entries.length === 0) return NONE
    return entries.map((entry) => {
      const known = standing?.orgId === entry.orgId ? standing : undefined
      const role = known?.roles.get(entry.id)
      return {
        ...entry,
        ...(known?.orgName ? { orgName: known.orgName } : {}),
        ...(role ? { role } : {}),
      }
    })
  }, [entries, standing])
}
