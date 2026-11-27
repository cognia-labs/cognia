/**
 * A person's team files session outside React (ADR-0262 S5, S6): their
 * collaboration context (`resolveCurrentCollabContext`) as a
 * `TeamFilesClient` over the grant exchange, and the workspaces whose team
 * files they can open. The Files location's hooks, the agent tools and the
 * run inputs all build on these.
 *
 * - **Workspaces**: every workspace of the org the person belongs to, with
 *   the `team-files` rollout's state there and their role, minus those where
 *   the feature is off. Capabilities that cannot be read (an older server, a
 *   failed request) list the workspace with an unknown state; the server
 *   still refuses what it does not serve.
 * - **Cached in memory**, keyed by the whole scope (endpoint, account, org,
 *   person) and shared while in flight, so an org switch never answers with
 *   the old org's list.
 */

import {
  fetchOrgCapabilities,
  type CollabFeatureState,
  type OrgCapabilitiesResult,
} from "@/lib/collab/capabilities"
import type { CollabClient, CollabWorkspace } from "@/lib/collab/client"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import type { WorkspaceRole } from "@/types/identity"

import { grantTransport, TeamFilesClient } from "./client"

export interface TeamFilesSession {
  client: TeamFilesClient
  orgId: string
  userId: string
  /** Distinguishes sessions (endpoint, account, org, person) for caches and effects. */
  scope: string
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

/**
 * This Host's person's team files session and collaboration context, or
 * `null` when there is no collaboration session to use.
 */
export async function resolveTeamFilesSession(
  resolveContext: () => Promise<CurrentCollabContext | null> = resolveCurrentCollabContext
): Promise<{ session: TeamFilesSession; context: CurrentCollabContext } | null> {
  const context = await resolveContext()
  return context ? { session: teamFilesSessionFor(context), context } : null
}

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

export interface TeamWorkspacesDeps {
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
