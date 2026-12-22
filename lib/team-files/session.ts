/**
 * A person's team files session outside React (ADR-0262): their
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
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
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
  /** Archived or retired: its files stay readable and nothing in it changes. */
  archived: boolean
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
/** Bumped on every invalidation so late responses never repopulate stale data. */
let cacheEpoch = 0

/** Forget every cached list (a scope change; tests). */
export function forgetTeamWorkspaces(): void {
  cacheEpoch += 1
  cache.clear()
  inflight.clear()
}

// Keep memory cache in lockstep with any scope transition outside React.
subscribeCollabScopeChanged(forgetTeamWorkspaces)

function scopeKey(context: CurrentCollabContext): string {
  return [context.client.baseUrl, context.localAccountId, context.orgId, context.userId].join("|")
}

/** A server without the lifecycle names no state, and refuses no write over it. */
function isArchived(workspace: Pick<CollabWorkspace, "state">): boolean {
  return workspace.state !== undefined && workspace.state !== "active"
}

interface DescribedWorkspace {
  workspace: TeamWorkspace | null
  /** True when capabilities failed to load and we returned a degraded placeholder. */
  degraded: boolean
}

/** One workspace with its rollout state and role, or null when the feature is off or it is hidden. */
async function describe(
  context: CurrentCollabContext,
  workspace: CollabWorkspace,
  fetchCapabilities: NonNullable<TeamWorkspacesDeps["fetchCapabilities"]>
): Promise<DescribedWorkspace> {
  let result: OrgCapabilitiesResult
  try {
    result = await fetchCapabilities(context.client, {
      orgId: context.orgId,
      workspaceId: workspace.id,
    })
  } catch {
    return {
      workspace: {
        id: workspace.id,
        name: workspace.name,
        role: null,
        featureState: null,
        archived: isArchived(workspace),
      },
      degraded: true,
    }
  }
  if (result.status === "hidden") return { workspace: null, degraded: false }
  const state = result.capabilities.features["team-files"].state
  if (state === "off") return { workspace: null, degraded: false }
  return {
    workspace: {
      id: workspace.id,
      name: workspace.name,
      role: result.capabilities.standing.workspaceRole,
      featureState: state,
      archived: isArchived(workspace),
    },
    degraded: false,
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
  const myEpoch = cacheEpoch
  const customFetchCapabilities = deps.fetchCapabilities
  const fetchCapabilities = customFetchCapabilities ?? fetchOrgCapabilities
  const promise = (async () => {
    // Request workspace roles & team-files rollout state in one round-trip,
    // falling back to per-workspace /capabilities on older servers or custom test stubs.
    const workspaces = await context.client.listWorkspaces(context.orgId, {
      includeTeamFiles: true,
    })
    const described = await Promise.all(
      workspaces.map(async (workspace): Promise<DescribedWorkspace> => {
        if (
          !customFetchCapabilities &&
          workspace.teamFilesFeatureState !== undefined &&
          workspace.teamFilesFeatureState !== null
        ) {
          if (workspace.teamFilesFeatureState === "off") {
            return { workspace: null, degraded: false }
          }
          return {
            workspace: {
              id: workspace.id,
              name: workspace.name,
              role: workspace.workspaceRole ?? null,
              featureState: workspace.teamFilesFeatureState,
              archived: isArchived(workspace),
            },
            degraded: false,
          }
        }
        return describe(context, workspace, fetchCapabilities)
      })
    )
    const listed = described
      .map((entry) => entry.workspace)
      .filter((workspace): workspace is TeamWorkspace => workspace !== null)
      .sort((a, b) => a.name.localeCompare(b.name))
    // Only commit to cache if no invalidation occurred while in flight.
    if (myEpoch === cacheEpoch) {
      cache.set(key, { at: (deps.now ?? Date.now)(), workspaces: listed })
    }
    return listed
  })()
  const tracked = promise.finally(() => {
    if (inflight.get(key) === tracked) {
      inflight.delete(key)
    }
  })
  inflight.set(key, tracked)
  return tracked
}
