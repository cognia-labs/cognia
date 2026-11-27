"use client"

/**
 * The person's team files client (ADR-0262 S5): their collaboration session
 * (`resolveCurrentCollabContext`) as a `TeamFilesClient` over the grant
 * exchange, plus who they are. `null` while resolving is `undefined`; `null`
 * means there is no collaboration session to use.
 */

import { useEffect, useState } from "react"

import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
import { grantTransport, TeamFilesClient } from "@/lib/team-files/client"

export interface TeamFilesSession {
  client: TeamFilesClient
  orgId: string
  userId: string
  /** Distinguishes sessions (endpoint, account, org, person) for caches and effects. */
  scope: string
}

export interface TeamFilesSessionDeps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

/** A team files session over a collaboration context. */
export function teamFilesSessionFor(context: CurrentCollabContext): TeamFilesSession {
  return {
    client: new TeamFilesClient({
      transport: grantTransport(context.client, context.orgId, context.client.baseUrl),
      orgId: context.orgId,
    }),
    orgId: context.orgId,
    userId: context.userId,
    scope: [context.client.baseUrl, context.localAccountId, context.orgId, context.userId].join(
      "|"
    ),
  }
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
