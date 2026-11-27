"use client"

/**
 * The person's team files session, live (ADR-0262 S5): `teamFilesSessionFor`
 * over their collaboration context, resolved again after a collaboration
 * scope change. `undefined` while resolving; `null` means there is no
 * collaboration session to use.
 */

import { useEffect, useState } from "react"

import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
import { teamFilesSessionFor, type TeamFilesSession } from "@/lib/team-files/session"

export interface TeamFilesSessionDeps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

export function useTeamFilesSession(
  deps: TeamFilesSessionDeps = {}
): TeamFilesSession | null | undefined {
  const [session, setSession] = useState<TeamFilesSession | null | undefined>(undefined)
  const [generation, setGeneration] = useState(0)
  const { resolveContext } = deps

  useEffect(() => {
    let cancelled = false
    ;(resolveContext ?? resolveCurrentCollabContext)()
      .then((context) => {
        if (!cancelled) setSession(context ? teamFilesSessionFor(context) : null)
      })
      .catch(() => {
        if (!cancelled) setSession(null)
      })
    return () => {
      cancelled = true
    }
  }, [resolveContext, generation])

  useEffect(() => subscribeCollabScopeChanged(() => setGeneration((value) => value + 1)), [])

  return session
}
