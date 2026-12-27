"use client"

/**
 * The person's team files session, live (ADR-0262): `teamFilesSessionFor`
 * over their collaboration context, resolved again after a collaboration
 * scope change. `undefined` while resolving; `null` means there is no
 * collaboration session to use.
 */

import { useEffect, useMemo, useState } from "react"

import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
import { teamFilesSessionFor, type TeamFilesSession } from "@/lib/team-files/session"

export interface TeamFilesSessionDeps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
  /** When false, defer resolving until the caller opens (e.g. closed dialogs, A15). */
  enabled?: boolean
}

/** The collaboration context behind the session, with the same three answers. */
export function useTeamFilesContext(
  deps: TeamFilesSessionDeps = {}
): CurrentCollabContext | null | undefined {
  const [context, setContext] = useState<CurrentCollabContext | null | undefined>(undefined)
  const [generation, setGeneration] = useState(0)
  const { resolveContext, enabled = true } = deps

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    ;(resolveContext ?? resolveCurrentCollabContext)()
      .then((resolved) => {
        if (!cancelled) setContext(resolved)
      })
      .catch(() => {
        if (!cancelled) setContext(null)
      })
    return () => {
      cancelled = true
    }
  }, [enabled, resolveContext, generation])

  useEffect(
    () =>
      subscribeCollabScopeChanged(() => {
        // Clear immediately so downstream consumers stop accepting late answers
        // from the departing scope while the new session resolves.
        setContext(undefined)
        setGeneration((value) => value + 1)
      }),
    []
  )

  return context
}

export function useTeamFilesSession(
  deps: TeamFilesSessionDeps = {}
): TeamFilesSession | null | undefined {
  const context = useTeamFilesContext(deps)
  return useMemo(() => (context ? teamFilesSessionFor(context) : context), [context])
}
