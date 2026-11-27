"use client"

/**
 * The workspaces whose team files this person can open (ADR-0262 S5), live:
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
 */

import { useCallback, useEffect, useState } from "react"

import {
  fetchOrgCapabilities,
  type CollabFeatureState,
  type OrgCapabilitiesResult,
} from "@/lib/collab/capabilities"
import type { CollabClient, CollabWorkspace } from "@/lib/collab/client"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
import type { WorkspaceRole } from "@/types/identity"

/** Reuse a list this young instead of asking again. */
export const TEAM_WORKSPACES_FRESH_MS = 30_000

export interface TeamWorkspace {
  id: string
  name: string
  /** The person's role there; null when the server did not say. */
  role: WorkspaceRole | null
  /** The `team-files` rollout there; null when unknown. Never `off` (those are left out). */
  featureState: Exclude<CollabFeatureState, "off"> | null
}

export type TeamWorkspacesView =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "error"; message: string }
  | { status: "ready"; workspaces: TeamWorkspace[] }

export interface TeamWorkspacesDeps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
  fetchCapabilities?: (
    client: Pick<CollabClient, "capabilities">,
    input: { orgId: string; workspaceId: string }
  ) => Promise<OrgCapabilitiesResult>
  now?: () => number
}

interface Loaded {
  at: number
  workspaces: TeamWorkspace[]
}

const cache = new Map<string, Loaded>()
const inflight = new Map<string, Promise<TeamWorkspace[]>>()

/** Forget every cached list (a scope change; tests). */
export function forgetTeamWorkspaces(): void {
  cache.clear()
  inflight.clear()
}

function scopeKey(context: CurrentCollabContext): string {
  return [context.client.baseUrl, context.localAccountId, context.orgId, context.userId].join("|")
}

/** One workspace with its rollout state and role, or null when the feature is off or it is hidden. */
async function describe(
  context: CurrentCollabContext,
  workspace: CollabWorkspace,
  fetchCapabilities: NonNullable<TeamWorkspacesDeps["fetchCapabilities"]>
): Promise<TeamWorkspace | null> {
  let result: OrgCapabilitiesResult
  try {
    result = await fetchCapabilities(context.client, {
      orgId: context.orgId,
      workspaceId: workspace.id,
    })
  } catch {
    return { id: workspace.id, name: workspace.name, role: null, featureState: null }
  }
  if (result.status === "hidden") return null
  const state = result.capabilities.features["team-files"].state
  if (state === "off") return null
  return {
    id: workspace.id,
    name: workspace.name,
    role: result.capabilities.standing.workspaceRole,
    featureState: state,
  }
}

/** Read the list for a scope (shared while in flight). */
export async function loadTeamWorkspaces(
  context: CurrentCollabContext,
  deps: TeamWorkspacesDeps = {}
): Promise<TeamWorkspace[]> {
  const key = scopeKey(context)
  const now = (deps.now ?? Date.now)()
  const cached = cache.get(key)
  if (cached && now - cached.at < TEAM_WORKSPACES_FRESH_MS) return cached.workspaces
  const running = inflight.get(key)
  if (running) return running
  const fetchCapabilities = deps.fetchCapabilities ?? fetchOrgCapabilities
  const promise = (async () => {
    const workspaces = await context.client.listWorkspaces(context.orgId)
    const described = await Promise.all(
      workspaces.map((workspace) => describe(context, workspace, fetchCapabilities))
    )
    const listed = described
      .filter((workspace): workspace is TeamWorkspace => workspace !== null)
      .sort((a, b) => a.name.localeCompare(b.name))
    cache.set(key, { at: (deps.now ?? Date.now)(), workspaces: listed })
    return listed
  })().finally(() => inflight.delete(key))
  inflight.set(key, promise)
  return promise
}

export function useTeamWorkspaces(deps: TeamWorkspacesDeps = {}): {
  view: TeamWorkspacesView
  retry: () => void
} {
  const [view, setView] = useState<TeamWorkspacesView>({ status: "loading" })
  const [generation, setGeneration] = useState(0)
  const { resolveContext, fetchCapabilities, now } = deps

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      try {
        const context = await (resolveContext ?? resolveCurrentCollabContext)()
        if (cancelled) return
        if (!context) {
          setView({ status: "signed-out" })
          return
        }
        const workspaces = await loadTeamWorkspaces(context, {
          ...(fetchCapabilities ? { fetchCapabilities } : {}),
          ...(now ? { now } : {}),
        })
        if (!cancelled) setView({ status: "ready", workspaces })
      } catch (error) {
        if (!cancelled) {
          setView({
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [generation, resolveContext, fetchCapabilities, now])

  useEffect(
    () =>
      subscribeCollabScopeChanged(() => {
        forgetTeamWorkspaces()
        setGeneration((value) => value + 1)
      }),
    []
  )

  const retry = useCallback(() => {
    forgetTeamWorkspaces()
    setView({ status: "loading" })
    setGeneration((value) => value + 1)
  }, [])

  return { view, retry }
}
