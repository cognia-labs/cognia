"use client"

/**
 * The workspaces whose team files this person can open (ADR-0262), live:
 * every workspace of their org they belong to, with the `team-files` rollout's
 * state there and their role, minus those where the feature is off.
 *
 * - **No collaboration session** (not signed in to an org, no server): the
 *   answer is `signed-out`, so the Files sidebar shows how to sign in instead of
 *   hiding the place.
 * - **Capabilities unknown** for a workspace (an older server, a failed
 *   request): it is listed with an unknown state, as `useCollabFeature` treats
 *   one; the server still refuses what it does not serve.
 * - **In memory only**, shared by everything mounted (the sidebar group, the
 *   location, the save dialog) and keyed by the whole scope, so an org switch
 *   never paints the old org's list; a collaboration scope change re-reads it.
 * - **Follows access changes**: the change feed says when this person's seat or a
 *   workspace changed, and Refresh asks again. Neither blanks the list on screen.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { CollabError } from "@/lib/collab/client"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
import { useCollabAccessSignal } from "@/hooks/collab/use-collab-access-signal"
import {
  forgetTeamWorkspaces,
  loadTeamWorkspaces,
  type TeamWorkspace,
  type TeamWorkspacesDeps as LoadTeamWorkspacesDeps,
} from "@/lib/team-files/session"

export interface TeamWorkspacesDeps extends LoadTeamWorkspacesDeps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
  /** When false, defer loading until the caller opens (e.g. closed dialogs, A15). */
  enabled?: boolean
}

export type TeamWorkspacesView =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "error"; message: string }
  | { status: "ready"; workspaces: TeamWorkspace[] }

export function useTeamWorkspaces(deps: TeamWorkspacesDeps = {}): {
  view: TeamWorkspacesView
  /** Start over: shows loading. For a list that failed. */
  retry: () => void
  /** Ask again behind what is on screen. */
  refresh: () => void
} {
  const [view, setView] = useState<TeamWorkspacesView>({ status: "loading" })
  const [generation, setGeneration] = useState(0)
  const { resolveContext, fetchCapabilities, now, enabled = true } = deps
  const userId = useRef<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const run = async () => {
      try {
        const context = await (resolveContext ?? resolveCurrentCollabContext)()
        if (cancelled) return
        if (!context) {
          userId.current = null
          setView({ status: "signed-out" })
          return
        }
        userId.current = context.userId
        const workspaces = await loadTeamWorkspaces(context, {
          ...(fetchCapabilities ? { fetchCapabilities } : {}),
          ...(now ? { now } : {}),
        })
        if (!cancelled) setView({ status: "ready", workspaces })
      } catch (error) {
        if (cancelled) return
        const refused =
          error instanceof CollabError && (error.status === 401 || error.status === 403)
        // A refresh that could not reach the server leaves the list as it was.
        setView((shown) =>
          shown.status === "ready" && !refused
            ? shown
            : { status: "error", message: error instanceof Error ? error.message : String(error) }
        )
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [enabled, generation, resolveContext, fetchCapabilities, now])

  useEffect(
    () =>
      subscribeCollabScopeChanged(() => {
        forgetTeamWorkspaces()
        setView({ status: "loading" })
        setGeneration((value) => value + 1)
      }),
    []
  )

  const retry = useCallback(() => {
    forgetTeamWorkspaces()
    setView({ status: "loading" })
    setGeneration((value) => value + 1)
  }, [])

  const refresh = useCallback(() => {
    forgetTeamWorkspaces()
    setGeneration((value) => value + 1)
  }, [])

  useCollabAccessSignal((signals) => {
    const mine = signals.some(
      (signal) =>
        signal.reason === "gap" ||
        ((signal.entity === "membership" || signal.entity === "workspace") &&
          (!signal.userId || !userId.current || signal.userId === userId.current))
    )
    if (mine) refresh()
  }, enabled)

  return { view, retry, refresh }
}
