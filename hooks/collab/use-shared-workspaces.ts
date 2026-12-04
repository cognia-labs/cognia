"use client"

/**
 * The shared workspaces this person can open without a folder on this device,
 * live (F30): the current collaboration org's directory mirror minus every
 * workspace a local row already stands for.
 *
 * Empty with no collaboration org, before the org is read, and before the
 * directory has been pulled: the switcher's "Shared with you" group simply
 * does not appear until there is something in it.
 */

import { useMemo } from "react"

import { useCurrentCollabOrgId } from "@/hooks/collab/use-current-collab-org"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import {
  sharedWorkspacesWithoutLocal,
  type SharedWorkspaceEntry,
  type SharedWorkspaceRow,
} from "@/lib/collab/shared-workspaces"
import { listCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import { useProjectStore } from "@/stores/project/project-store"

const NONE: SharedWorkspaceEntry[] = []

export interface UseSharedWorkspacesDeps {
  readOrgId?: () => Promise<string | null>
}

export function useSharedWorkspaces(deps: UseSharedWorkspacesDeps = {}): SharedWorkspaceEntry[] {
  const orgId = useCurrentCollabOrgId(deps.readOrgId ? { read: deps.readOrgId } : {})
  const projects = useProjectStore((state) => state.projects)
  const rows = useClientLiveQuery<readonly SharedWorkspaceRow[]>(
    () => (orgId ? listCollabWorkspaces(orgId) : []),
    [orgId],
    NONE
  )
  return useMemo(() => {
    if (!orgId || !rows || rows.length === 0) return NONE
    return sharedWorkspacesWithoutLocal(
      // A row from a previous org's read never reaches the list.
      rows.filter((row) => row.orgId === orgId),
      new Set(projects.map((project) => project.id))
    )
  }, [orgId, rows, projects])
}
