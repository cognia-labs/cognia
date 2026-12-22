/**
 * The one place the collaboration plane is actually pulled — ADR-0149 §6.
 *
 * # Why Batch 7 starts here
 *
 * Batches 3, 5 and 6 each built a working piece of this plane and each ended
 * the same way: nothing called it. `pullCollabIssues` had no production
 * caller, `workspaceMemberships` had no writer, and the share service's org
 * routes had no client. All three were waiting on the same missing thing — a
 * place that knows where the server is, who is signed in, and when to ask.
 *
 * This is that place, and it is host-neutral on purpose: `lib/issues/boot.ts`
 * runs it on the desktop and the cloud brain runs the same body.
 *
 * # Unconfigured is not an error
 *
 * A profile with no collaboration server, or one nobody has signed in on, is
 * the ordinary state. It reports `skipped` with a reason rather than throwing,
 * because a caller that has to distinguish "not set up" from "the network is
 * down" by parsing an error message will eventually get it wrong.
 *
 * Memberships are pulled BEFORE issues. The board renders what the mirror
 * holds; who you are decides what you may see of it, and refreshing the rows
 * before the standing that explains them is the order that shows a stale
 * badge rather than a wrong one.
 */

import { loggers } from "@cognia/logging"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { captureDatabaseScope } from "@/lib/db/schema"
import { reconcileUserId, type ReconcileUserIdDeps } from "@/lib/identity/reconcile-user-id"
import { UserBindingRegistry } from "@/lib/identity/user-binding"
import { readActiveAccessToken } from "@/lib/logto/app-session"
import { createPlatformFetch } from "@/lib/network/platform-fetch"

import { CollabClient, CollabError, type CollabFetch } from "./client"
import { loadCollabConnection } from "./connection"
import { isMirrorDirectoryStale } from "./mirror-pull"
import {
  forgetCollabOrg,
  pullCollabActivity,
  pullCollabIssues,
  pullCollabMemberships,
  pullCollabWorkspaces,
  pullCollabRosters,
  type RosterRefresh,
} from "./sync"

const log = loggers.shell

export type CollabSkipReason =
  /** No collaboration server is configured for this profile. */
  | "not-configured"
  /** Nobody has signed in on this profile, so there is no person to be. */
  | "not-signed-in"
  /** Signed in, but the binding names no org — a personal account. */
  | "no-org"
  /**
   * The profile was switched, locked or pointed at another server while this
   * refresh was out; it wrote nothing after that.
   */
  | "profile-changed"

/**
 * The independently refreshable parts of the plane (ADR-0206). Identity and
 * this person's own memberships always run: they decide what the other legs
 * may show, so skipping them could leave rows visible that should not be.
 */
export type CollabRefreshLeg = "workspaces" | "issues" | "activity"

export const ALL_COLLAB_REFRESH_LEGS: readonly CollabRefreshLeg[] = [
  "workspaces",
  "issues",
  "activity",
]

export type RefreshCollabPlaneResult =
  | { status: "skipped"; reason: CollabSkipReason }
  | {
      status: "refreshed" | "partial"
      rosters?: RosterRefresh
      failedLegs?: CollabRefreshLeg[]
      orgId: string
      userId: string
      /**
       * Set when this refresh replaced a locally derived user id with the one
       * the server assigned. Names the id that was retired.
       */
      reconciledFrom?: string
      issues: number
      /** Workspaces this person holds, from `memberships/me`. */
      workspaces: number
      /** People across every roster pulled — 0 until a roster is readable. */
      members: number
      orgMember: boolean
      /** Plan headers mirrored for this org. */
      plans: number
      /** Runs mirrored for this org. */
      runs: number
      /**
       * The legs this refresh ran: those asked for, and the row legs when the
       * visible workspaces changed. Counts for a leg that did not run are 0 and
       * say nothing about the mirror.
       */
      legs: CollabRefreshLeg[]
    }

export interface RefreshCollabPlaneDeps {
  /** Defaults to the profile this runtime is serving. */
  localAccountId?: string
  registry?: UserBindingRegistry
  fetchImpl?: CollabFetch
  /** Injectable so a test need not reach the keyring. */
  accessToken?: (localAccountId: string) => Promise<string | null>
  /** Injectable so the id reconciliation can be observed without a host. */
  reconcile?: (
    input: Parameters<typeof reconcileUserId>[0],
    deps?: ReconcileUserIdDeps
  ) => Promise<unknown>
  now?: () => number
  /** Refresh only these legs; every leg when absent. */
  legs?: readonly CollabRefreshLeg[]
  /** Limit a workspace leg to the seats touched by a membership write. */
  rosterWorkspaceIds?: readonly string[]
  /** What the caller knows about the rows behind the issue and activity legs. */
  rows?: CollabRowScope
}

/**
 * Narrows (or widens) what the issue and activity legs read. Without it a leg
 * reads the least `pullMirror` can prove sufficient.
 */
export interface CollabRowScope {
  /** Change frames were lost: compare against the whole listing. */
  full?: boolean
  /** The only workspaces whose rows are known to have changed. */
  workspaceIds?: readonly string[]
}

/**
 * A token that is good now, refreshed if it had to be. Reading the keyring
 * directly would hand the plane an expired token and turn "refresh me" into a
 * 401 indistinguishable from a revoked login.
 */
async function defaultAccessToken(localAccountId: string): Promise<string | null> {
  return readActiveAccessToken(localAccountId)
}

export type ResolvedCollabClient =
  | { status: "skipped"; reason: CollabSkipReason }
  | {
      status: "ready"
      client: CollabClient
      binding: NonNullable<Awaited<ReturnType<UserBindingRegistry["get"]>>> & { orgId: string }
      readToken: (localAccountId: string) => Promise<string | null>
    }

/**
 * The client and org this profile would talk to, or why there is none. Shared
 * by the refresh and the change feed so both answer "configured? signed in?
 * in an org?" the same way.
 */
export async function resolveCollabClient(
  deps: Pick<
    RefreshCollabPlaneDeps,
    "localAccountId" | "registry" | "fetchImpl" | "accessToken" | "now"
  > = {}
): Promise<ResolvedCollabClient> {
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  const connection = loadCollabConnection(localAccountId)
  if (!connection) return { status: "skipped", reason: "not-configured" }

  const registry = deps.registry ?? new UserBindingRegistry()
  const binding = await registry.get(localAccountId)
  if (!binding) return { status: "skipped", reason: "not-signed-in" }
  if (!binding.orgId) return { status: "skipped", reason: "no-org" }

  const readToken = deps.accessToken ?? defaultAccessToken
  const client = new CollabClient({
    baseUrl: connection.baseUrl,
    accessToken: () => readToken(localAccountId),
    // The platform transport rather than bare `fetch`: the desktop routes
    // through the configured proxy, and a direct fetch here would be the one
    // call that ignored it.
    fetchImpl: deps.fetchImpl ?? createPlatformFetch(),
    ...(deps.now ? { now: deps.now } : {}),
  })
  return { status: "ready", client, binding: { ...binding, orgId: binding.orgId }, readToken }
}

/**
 * Run a step that asks the org about this person's own standing, and forget the
 * org's mirror if the org refuses.
 *
 * A 403 on the grant or on `memberships/me` is the org saying "you are not one
 * of us", not a failed request. Everything mirrored for that org stops being
 * this person's to see. A suspended org refuses everybody the same way, and is
 * different: its directory mirror is cleared, because the next refresh after it
 * resumes restores that, while the person's shared conversations are kept, since
 * suspension keeps membership and data (ADR-0253 §4). Only these two steps
 * qualify: a 403 on a later listing can be a paused feature, which says nothing
 * about standing. A transient failure leaves the mirror as it was.
 */
async function forgettingRefusedOrg<T>(
  client: CollabClient,
  orgId: string,
  assertCurrent: () => void,
  step: () => Promise<T>
): Promise<T> {
  try {
    return await step()
  } catch (cause) {
    if (cause instanceof CollabError && cause.status === 403) {
      await forgetCollabOrg(orgId, assertCurrent)
      if (cause.isOrgSuspended) {
        log.info("collab: the org is suspended; its mirror was cleared", { orgId })
        throw cause
      }
      // The shared conversations are the org's too. Their own sync only drops a
      // room it can still list or ask about, and an org that refuses the grant
      // answers neither.
      const { purgeRevokedOrgSharedSessions } = await import("./shared-chat-sync")
      await purgeRevokedOrgSharedSessions(orgId, client.baseUrl, assertCurrent)
      log.info("collab: the org refused this person; its mirror was cleared", { orgId })
    }
    throw cause
  }
}

/**
 * Refresh this profile's slice of the collaboration plane.
 *
 * Throws only when a configured, signed-in profile could not be refreshed —
 * which is a real failure a caller may want to surface. Everything else comes
 * back as `skipped`.
 */
export async function refreshCollabPlane(
  deps: RefreshCollabPlaneDeps = {}
): Promise<RefreshCollabPlaneResult> {
  return runRefresh(deps, false)
}

class RefreshTargetChangedError extends Error {
  constructor() {
    super("the profile or its collaboration server changed during the refresh")
    this.name = "RefreshTargetChangedError"
  }
}

async function runRefresh(
  deps: RefreshCollabPlaneDeps,
  quiet: boolean
): Promise<RefreshCollabPlaneResult> {
  // Every answer below belongs to the profile that asked. The mirror functions
  // open whichever database is active when they write, so a switch while a
  // request is out would file one profile's organization under another (R01).
  // Taken before the first await and asserted right before each write.
  const scope = captureDatabaseScope()
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  // Asked for by work that outlived its own profile.
  if (localAccountId !== getActiveAccountId()) {
    return { status: "skipped", reason: "profile-changed" }
  }
  // Rows are filed by organization, not by server, so an answer from a server
  // this profile no longer uses must not land either.
  const baseUrl = loadCollabConnection(localAccountId)?.baseUrl
  const isCurrent = () =>
    scope.isActive() && loadCollabConnection(localAccountId)?.baseUrl === baseUrl
  const assertCurrent = () => {
    if (!isCurrent()) throw new RefreshTargetChangedError()
  }
  try {
    return await runScopedRefresh({ ...deps, localAccountId }, quiet, assertCurrent)
  } catch (error) {
    if (isCurrent()) throw error
    log.info("collab: the profile changed during a refresh; its answer was dropped")
    return { status: "skipped", reason: "profile-changed" }
  }
}

async function runScopedRefresh(
  deps: RefreshCollabPlaneDeps & { localAccountId: string },
  quiet: boolean,
  assertCurrent: () => void
): Promise<RefreshCollabPlaneResult> {
  const { localAccountId } = deps
  const pullDeps = { assertCurrent, ...(deps.now ? { now: deps.now } : {}) }

  const resolved = await resolveCollabClient(deps)
  if (resolved.status === "skipped") return resolved
  const { client, binding, readToken } = resolved

  // The server is the authority for who this person IS. A profile bound
  // before the server existed carries a derived id, and every row the pulls
  // below write would otherwise land under a different person. Reconciling
  // FIRST is what makes those rows, and "assigned to me", line up.
  const identity = await forgettingRefusedOrg(client, binding.orgId, assertCurrent, () =>
    client.identity(binding.orgId)
  )
  let reconciledFrom: string | undefined
  if (binding.userId && identity.userId !== binding.userId) {
    const token = await readToken(localAccountId)
    assertCurrent()
    await (deps.reconcile ?? reconcileUserId)(
      {
        localAccountId,
        legacyUserId: binding.userId,
        canonicalUserId: identity.userId,
        orgId: binding.orgId,
        ...(token ? { accessToken: token } : {}),
        ...(deps.now ? { now: deps.now() } : {}),
      },
      { registry: deps.registry, assertCurrent }
    )
    reconciledFrom = binding.userId
    log.info("collab: reconciled the profile to the server's user id", {
      from: binding.userId,
      to: identity.userId,
    })
  }

  const memberships = await forgettingRefusedOrg(client, binding.orgId, assertCurrent, () =>
    pullCollabMemberships(client, { orgId: binding.orgId }, pullDeps)
  )
  // Workspaces second: their rosters write OTHER people into the projection,
  // and doing that before this caller's own memberships are settled would let
  // a roster's `orgMember` fact race the authoritative answer about oneself.
  const legs = new Set(deps.legs ?? ALL_COLLAB_REFRESH_LEGS)
  const failedLegs: CollabRefreshLeg[] = []
  async function run<T>(leg: CollabRefreshLeg, empty: T, pull: () => Promise<T>): Promise<T> {
    if (!legs.has(leg)) return empty
    try {
      return await pull()
    } catch (error) {
      if (!quiet || error instanceof RefreshTargetChangedError) throw error
      log.warn("collab: refresh leg failed", { leg, error: String(error) })
      failedLegs.push(leg)
      return empty
    }
  }
  const workspaces = await run<{ members: number; rosters?: RosterRefresh }>(
    "workspaces",
    { members: 0 },
    async () => {
      if (deps.rosterWorkspaceIds)
        return pullCollabRosters(
          client,
          binding.orgId,
          deps.rosterWorkspaceIds,
          deps.now?.() ?? Date.now(),
          true,
          { assertCurrent }
        )
      const { loadActiveProjectId } = await import("@/lib/db/projects")
      assertCurrent()
      return pullCollabWorkspaces(
        client,
        {
          orgId: binding.orgId,
          callerId: memberships.userId,
          priorityWorkspaceId: await loadActiveProjectId(),
        },
        pullDeps
      )
    }
  )
  if (workspaces.rosters?.failed.length) failedLegs.push("workspaces")
  // Access appears and disappears without any row being written, so a changed
  // directory makes the rows held for the old one wrong whichever leg was asked
  // for (a retry asks for the workspace leg alone).
  if (legs.has("workspaces") && (await isMirrorDirectoryStale(binding.orgId))) {
    legs.add("issues").add("activity")
  }
  const rowScope = {
    orgId: binding.orgId,
    ...(deps.rows?.full ? { full: true } : {}),
    ...(deps.rows?.workspaceIds ? { changedWorkspaceIds: deps.rows.workspaceIds } : {}),
  }
  const issues = await run<{ count: number }>("issues", { count: 0 }, () =>
    pullCollabIssues(client, rowScope, pullDeps)
  )
  const activity = await run<{ plans: number; runs: number }>(
    "activity",
    { plans: 0, runs: 0 },
    () => pullCollabActivity(client, rowScope, pullDeps)
  )
  return {
    status: failedLegs.length ? "partial" : "refreshed",
    ...(failedLegs.length ? { failedLegs } : {}),
    ...(workspaces.rosters ? { rosters: workspaces.rosters } : {}),
    orgId: binding.orgId,
    userId: memberships.userId,
    ...(reconciledFrom ? { reconciledFrom } : {}),
    issues: issues.count,
    workspaces: memberships.workspaces,
    members: workspaces.members,
    orgMember: memberships.orgMember,
    plans: activity.plans,
    runs: activity.runs,
    legs: ALL_COLLAB_REFRESH_LEGS.filter((leg) => legs.has(leg)),
  }
}

/**
 * Best-effort refresh for a boot path.
 *
 * A collaboration server that is unreachable at start-up must not stop the
 * issue tracker from booting: the board's local rows are the ones that matter
 * most, and they need no network at all.
 */
export async function refreshCollabPlaneQuietly(
  deps: RefreshCollabPlaneDeps = {}
): Promise<RefreshCollabPlaneResult | null> {
  try {
    return await runRefresh(deps, true)
  } catch (error) {
    log.warn("collab: refresh failed", { error: String(error) })
    return null
  }
}
