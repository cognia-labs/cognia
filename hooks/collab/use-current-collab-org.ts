"use client"

/**
 * The org this profile's collaboration plane is scoped to right now, live.
 *
 * The org-keyed mirrors (`collabOrgWorkspaces`, the rosters, plans, runs and
 * issues) answer only for a named org: the server keys a workspace by
 * `(org_id, id)`, and the same workspace id can exist in two orgs (F25). A
 * component that shows a workspace's shared rows reads the org from here and
 * passes it with the workspace id.
 *
 * `undefined` while the binding is being read, `null` when there is no
 * collaboration org. An org switch re-reads it at once.
 */

import { useEffect, useRef, useState } from "react"

import { readCurrentCollabOrgId } from "@/lib/collab/runtime-client"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"

export interface UseCurrentCollabOrgIdDeps {
  read?: () => Promise<string | null>
}

export function useCurrentCollabOrgId(
  deps: UseCurrentCollabOrgIdDeps = {}
): string | null | undefined {
  const readRef = useRef(deps.read ?? readCurrentCollabOrgId)
  useEffect(() => {
    readRef.current = deps.read ?? readCurrentCollabOrgId
  })
  const [orgId, setOrgId] = useState<string | null | undefined>(undefined)
  const [scopeVersion, setScopeVersion] = useState(0)

  useEffect(
    () =>
      subscribeCollabScopeChanged(() => {
        // Hide the old org's answer at once rather than after the re-read.
        setOrgId(undefined)
        setScopeVersion((value) => value + 1)
      }),
    []
  )

  useEffect(() => {
    let cancelled = false
    void readRef
      .current()
      .then((next) => {
        if (!cancelled) setOrgId(next)
      })
      .catch(() => {
        if (!cancelled) setOrgId(null)
      })
    return () => {
      cancelled = true
    }
  }, [scopeVersion])

  return orgId
}
