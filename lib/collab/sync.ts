/**
 * Pulling the collaboration plane into its local mirror — ADR-0149 §6.
 *
 * One direction only. The server is authoritative; this refreshes the cache the
 * board reads. Nothing here writes back, and until a write path exists there is
 * no conflict to resolve, which is why this module has no merge logic at all.
 *
 * # Failure is not emptiness
 *
 * A pull that fails leaves the mirror exactly as it was. That is deliberate:
 * blanking the board because a token expired or the network dropped would make
 * a transient failure look like "your team deleted everything". The caller gets
 * the error and decides whether to show a stale badge.
 */

import {
  countCollabIssues,
  mergeCollabIssues,
  replaceCollabIssues,
} from "@/lib/db/collab-issue-mirror"
import type { CollabIssueMirrorRow } from "@/lib/db/collab-issue-mirror-types"
import { countCollabPlans, mergeCollabPlans, replaceCollabPlans } from "@/lib/db/collab-plan-mirror"
import type { CollabPlanMirrorRow } from "@/lib/db/collab-plan-mirror-types"
import { countCollabRuns, mergeCollabRuns, replaceCollabRuns } from "@/lib/db/collab-run-mirror"
import type { CollabRunMirrorRow } from "@/lib/db/collab-run-mirror-types"
import {
  pruneCollabWorkspaces,
  removeCollabWorkspace,
  replaceCollabWorkspaces,
} from "@/lib/db/collab-workspace-mirror"
import type { CollabWorkspaceMirrorRow } from "@/lib/db/collab-workspace-mirror-types"
import {
  pruneWorkspaceRosters,
  removeOrgMembershipProjection,
  removeWorkspaceRoster,
  replaceWorkspaceRosters,
  replaceUserMemberships,
} from "@/lib/db/identity"

import {
  CollabError,
  type CollabClient,
  type CollabIssue,
  type CollabPlan,
  type CollabRun,
  type CollabWorkspaceMember,
} from "./client"
import { forgetMirrorPullState, pullMirror, type MirrorPullScope } from "./mirror-pull"

/**
 * Whether a failed read is the server's answer rather than a failure to get
 * one: 403 (no standing, or the org suspended) and 404 (hidden from this
 * person). A dropped connection or a 5xx says nothing about access and leaves
 * the mirror alone; one of these says the mirrored rows are no longer this
 * person's to see.
 */
export function isAccessRefusal(cause: unknown): boolean {
  return cause instanceof CollabError && (cause.status === 403 || cause.status === 404)
}

export interface PullCollabIssuesResult {
  /** How many rows the mirror now holds for the pulled scope. */
  count: number
  fetchedAt: number
}

export interface PullCollabIssuesDeps {
  now?: () => number
  /**
   * Throws once the profile this pull was made for is no longer the open one.
   * Called with no await between it and the write: each mirror function opens
   * the active database in its first synchronous step.
   */
  assertCurrent?: () => void
}

/** Turn a server issue into a mirror row. No reshaping beyond the timestamp. */
export function toMirrorRow(issue: CollabIssue, fetchedAt: number): CollabIssueMirrorRow {
  return {
    id: issue.id,
    orgId: issue.orgId,
    workspaceId: issue.workspaceId,
    issueProjectId: issue.issueProjectId,
    ...(issue.body ? { body: issue.body } : {}),
    title: issue.title,
    status: issue.status,
    priority: issue.priority,
    boardOrder: issue.boardOrder,
    ...(issue.assignee ? { assignee: issue.assignee } : {}),
    createdBy: issue.createdBy,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    ...(issue.revision !== undefined ? { revision: issue.revision } : {}),
    ...(issue.createdOperationId ? { createdOperationId: issue.createdOperationId } : {}),
    ...(issue.lastOperationId ? { lastOperationId: issue.lastOperationId } : {}),
    fetchedAt,
  }
}

/**
 * Refresh the mirror for one org, optionally narrowed to one workspace.
 *
 * The narrowing is passed through to the replace, so a workspace-scoped pull
 * never deletes rows belonging to a workspace it did not ask about. How much of
 * an org-wide pull is read is `pullMirror`'s to decide.
 */
export async function pullCollabIssues(
  client: CollabClient,
  scope: MirrorPullScope,
  deps: PullCollabIssuesDeps = {}
): Promise<PullCollabIssuesResult> {
  const now = deps.now ?? (() => Date.now())
  const fetchedAt = now()
  const count = await pullMirror(
    client,
    scope,
    {
      resource: "issues",
      list: (query) => client.listIssues(scope.orgId, query),
      toRow: (issue) => toMirrorRow(issue, fetchedAt),
      replace: replaceCollabIssues,
      merge: mergeCollabIssues,
      count: countCollabIssues,
    },
    now,
    deps.assertCurrent
  )
  return { count, fetchedAt }
}

export interface PullCollabMembershipsResult {
  userId: string
  /** Workspace memberships the projection now holds for this person and org. */
  workspaces: number
  /** True when the server says this person is in the org itself. */
  orgMember: boolean
}

/**
 * Refresh what ONE person holds in one org — ADR-0149 §4.
 *
 * # Why this exists
 *
 * `orgMemberships` and `workspaceMemberships` have had no filler since they
 * were created. Sign-in writes an org membership *guessed* from the token's
 * `organization_roles`, and nothing at all wrote a workspace one — so "guest"
 * was a shape the code could describe and nothing could ever be in. This is
 * the writer, and it replaces the guess with what the server actually says.
 *
 * # Scoped to this person, not to the org
 *
 * The projection may hold rows for other people (a roster the server sent for
 * some other reason), so the replace deletes only this caller's rows in this
 * org. Wiping the org would delete facts this pull was never told about.
 */
export async function pullCollabMemberships(
  client: CollabClient,
  scope: { orgId: string },
  deps: PullCollabIssuesDeps = {}
): Promise<PullCollabMembershipsResult> {
  const now = deps.now ?? (() => Date.now())
  const at = now()

  const memberships = await client.myMemberships(scope.orgId)
  // Defensive, like the issue pull: a server answering about another org must
  // not have its answer filed under this one.
  if (memberships.orgId !== scope.orgId) {
    throw new Error(
      `collaboration plane answered for ${memberships.orgId} when asked about ${scope.orgId}`
    )
  }
  const userId = memberships.userId

  deps.assertCurrent?.()
  await replaceUserMemberships(memberships, at)
  // Whoever does not administer the org sees exactly the workspaces they hold a
  // seat in, so a withdrawn seat hides that workspace now. Waiting for the
  // directory would keep its rows readable for as long as that read fails.
  if (memberships.orgRole !== "owner" && memberships.orgRole !== "admin") {
    const visible = new Set(memberships.workspaces.map((seat) => seat.workspaceId))
    deps.assertCurrent?.()
    await pruneCollabWorkspaces(scope.orgId, visible)
    deps.assertCurrent?.()
    await pruneWorkspaceRosters({ orgId: scope.orgId, listed: visible, exceptUserId: userId })
  }

  return {
    userId,
    workspaces: memberships.workspaces.length,
    orgMember: Boolean(memberships.orgRole),
  }
}

export interface RosterRefresh {
  targeted: boolean
  updated: string[]
  failed: string[]
  removed: string[]
}

export interface PullCollabWorkspacesResult {
  rosters: RosterRefresh
  /** Workspaces the mirror now holds for this org. */
  workspaces: number
  /** People across every roster pulled, counting somebody in two once each. */
  members: number
  fetchedAt: number
}

/**
 * Refresh one org's workspaces and their rosters — ADR-0149 §6.
 *
 * # Why the roster comes with the workspace
 *
 * A guest holds a workspace they did not create, so they have no local
 * `projects` row for it and no way to learn its name. And a roster is what
 * makes "guest" visible to anybody but the guest: `pullCollabMemberships`
 * reports only the caller, so without this the projection knows exactly one
 * person per workspace — which is not a roster.
 *
 * Publish the active workspace first. New services return up to 20 other
 * rosters per request. For older services bound concurrent single reads.
 * Apply each batch in directory order because workspaces can share members.
 *
 * A roster that fails leaves that workspace's rows alone and does not abort the
 * rest: one workspace losing read access must not blank the others. A roster
 * the server refuses (403/404) is an answer, not a failure: that workspace
 * leaves the directory with its roster.
 *
 * `scope.callerId` is the person this refresh is for. Their own seats are
 * `pullCollabMemberships`'s to keep (`memberships/me` is the authority on
 * them), so pruning by the directory leaves them alone.
 */
export async function pullCollabWorkspaces(
  client: CollabClient,
  scope: { orgId: string; callerId?: string; priorityWorkspaceId?: string | null },
  deps: PullCollabIssuesDeps = {}
): Promise<PullCollabWorkspacesResult> {
  const now = deps.now ?? (() => Date.now())
  const fetchedAt = now()

  const workspaces = await client.listWorkspaces(scope.orgId)
  const rows: CollabWorkspaceMirrorRow[] = workspaces
    // Defensive, like the issue pull: a server answering about another org
    // must not have its answer filed under this one.
    .filter((workspace) => workspace.orgId === scope.orgId)
    .map((workspace) => ({
      id: workspace.id,
      orgId: workspace.orgId,
      name: workspace.name,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
      // The lifecycle the shared view and the switcher read; a server
      // without it sends neither field.
      ...(workspace.state ? { state: workspace.state } : {}),
      ...(workspace.purgeAfter !== undefined ? { purgeAfter: workspace.purgeAfter } : {}),
      fetchedAt,
    }))
  deps.assertCurrent?.()
  await replaceCollabWorkspaces(scope.orgId, rows)
  deps.assertCurrent?.()
  // The directory IS the set this person can see. Rows and rosters of
  // workspaces it no longer lists are access the person no longer has.
  await pruneCollabWorkspaces(scope.orgId, new Set(rows.map((row) => row.id)))
  deps.assertCurrent?.()
  await pruneWorkspaceRosters({
    orgId: scope.orgId,
    listed: new Set(rows.map((row) => row.id)),
    ...(scope.callerId ? { exceptUserId: scope.callerId } : {}),
  })

  const result = await pullCollabRosters(
    client,
    scope.orgId,
    rows.map((row) => row.id),
    fetchedAt,
    false,
    {
      priorityWorkspaceId: scope.priorityWorkspaceId,
      supportsBatch: workspaces[0]?.rosterBatch === true,
      assertCurrent: deps.assertCurrent,
    }
  )
  return { workspaces: rows.length, ...result, fetchedAt }
}

const ROSTER_CONCURRENCY = 4

export async function pullCollabRosters(
  client: CollabClient,
  orgId: string,
  workspaceIds: readonly string[],
  fetchedAt: number,
  targeted: boolean,
  options: {
    priorityWorkspaceId?: string | null
    supportsBatch?: boolean
    assertCurrent?: () => void
  } = {}
): Promise<{ members: number; rosters: RosterRefresh }> {
  const { priorityWorkspaceId, supportsBatch = false, assertCurrent } = options
  const rosters: RosterRefresh = { targeted, updated: [], failed: [], removed: [] }
  let members = 0
  // One commit per page of answers. A commit per workspace woke every view of
  // the people and seats once for each workspace in the org.
  async function apply(answers: readonly [string, CollabWorkspaceMember[] | undefined][]) {
    const readable: { workspaceId: string; members: CollabWorkspaceMember[] }[] = []
    const refused: string[] = []
    for (const [workspaceId, people] of answers) {
      if (people) readable.push({ workspaceId, members: people })
      else refused.push(workspaceId)
    }
    assertCurrent?.()
    await replaceWorkspaceRosters({ orgId, rosters: readable, now: fetchedAt })
    for (const roster of readable) {
      rosters.updated.push(roster.workspaceId)
      members += roster.members.length
    }
    for (const workspaceId of refused) {
      assertCurrent?.()
      await removeWorkspaceRoster(orgId, workspaceId)
      assertCurrent?.()
      await removeCollabWorkspace(orgId, workspaceId)
      rosters.removed.push(workspaceId)
    }
  }
  async function singles(ids: readonly string[]) {
    for (let i = 0; i < ids.length; i += ROSTER_CONCURRENCY) {
      const batch = ids.slice(i, i + ROSTER_CONCURRENCY)
      const results = await Promise.allSettled(
        batch.map(async (id) => client.listWorkspaceMembers(orgId, id))
      )
      const answers: [string, CollabWorkspaceMember[] | undefined][] = []
      for (const [index, result] of results.entries()) {
        const id = batch[index]
        if (result.status === "fulfilled") answers.push([id, result.value])
        else if (isAccessRefusal(result.reason)) answers.push([id, undefined])
        else rosters.failed.push(id)
      }
      await apply(answers)
    }
  }
  // Publish the open workspace before waiting for any unrelated roster.
  const priority =
    priorityWorkspaceId && workspaceIds.includes(priorityWorkspaceId) ? priorityWorkspaceId : null
  if (priority) await singles([priority])
  const rest = priority ? workspaceIds.filter((id) => id !== priority) : workspaceIds
  if (supportsBatch && rest.length > 1) {
    for (let i = 0; i < rest.length; i += 20) {
      const ids = rest.slice(i, i + 20)
      let page: Record<string, CollabWorkspaceMember[]>
      try {
        page = await client.listWorkspaceRosters(orgId, ids)
      } catch (error) {
        // A rolling deployment can still route this page to the previous service.
        if (error instanceof CollabError && (error.status === 404 || error.status === 405))
          await singles(ids)
        else rosters.failed.push(...ids)
        continue
      }
      await apply(ids.map((id) => [id, Object.hasOwn(page, id) ? page[id] : undefined]))
    }
  } else await singles(rest)
  return { members, rosters }
}

/**
 * Forget everything this client mirrored for one org.
 *
 * For an org that refused this person outright (offboarded, or the org
 * suspended): its directory, rosters, issues, plans and runs are no longer
 * theirs to see, and keeping them on screen would be the projection outliving
 * the revocation. Rebuildable caches only; a later successful refresh puts back
 * whatever the server shows again.
 */
export async function forgetCollabOrg(orgId: string, assertCurrent?: () => void): Promise<void> {
  for (const clear of [
    () => replaceCollabWorkspaces(orgId, []),
    () => removeOrgMembershipProjection(orgId),
    () => replaceCollabIssues({ orgId }, []),
    () => replaceCollabPlans({ orgId }, []),
    () => replaceCollabRuns({ orgId }, []),
  ]) {
    assertCurrent?.()
    await clear()
  }
  forgetMirrorPullState(orgId)
}

export interface PullCollabActivityResult {
  /** Plan headers the mirror now holds for this org. */
  plans: number
  /** Runs the mirror now holds for this org. */
  runs: number
  fetchedAt: number
}

/** Turn a server plan header into a mirror row. No reshaping beyond the stamp. */
export function toPlanMirrorRow(plan: CollabPlan, fetchedAt: number): CollabPlanMirrorRow {
  return {
    id: plan.id,
    orgId: plan.orgId,
    workspaceId: plan.workspaceId,
    title: plan.title,
    ...(plan.description ? { description: plan.description } : {}),
    status: plan.status,
    totalSteps: plan.totalSteps,
    completedSteps: plan.completedSteps,
    createdBy: plan.createdBy,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    ...(plan.endedAt === undefined ? {} : { endedAt: plan.endedAt }),
    fetchedAt,
  }
}

export function toRunMirrorRow(run: CollabRun, fetchedAt: number): CollabRunMirrorRow {
  return {
    id: run.id,
    orgId: run.orgId,
    workspaceId: run.workspaceId,
    ...(run.issueId ? { issueId: run.issueId } : {}),
    ...(run.planId ? { planId: run.planId } : {}),
    title: run.title,
    kind: run.kind,
    status: run.status,
    startedBy: run.startedBy,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
    ...(run.summary ? { summary: run.summary } : {}),
    ...(run.error ? { error: run.error } : {}),
    // A server that sent no `artifacts` key at all means "none", not "unknown":
    // the field is `#[serde(default)]` on the wire and always present in
    // practice, and an undefined array here would break every `.map` downstream.
    artifacts: run.artifacts ?? [],
    fetchedAt,
  }
}

/**
 * Refresh one org's plans and runs — ADR-0149 §6, Batch 7c.
 *
 * # Two requests, not two per plan
 *
 * Plan headers and runs are one listing each. The steps of a plan are NOT
 * pulled: they come from the single-plan route, so mirroring them would cost
 * one request per plan on every refresh, and nothing renders them yet. That is
 * the same call `pullCollabWorkspaces` had to make about rosters and reached
 * the opposite answer, because a roster is what makes a guest visible to
 * anybody and a step list currently makes nobody see anything.
 *
 * Both writes are org-scoped, so a client in two orgs never has one pull
 * delete the other's rows.
 */
export async function pullCollabActivity(
  client: CollabClient,
  scope: Omit<MirrorPullScope, "workspaceId">,
  deps: PullCollabIssuesDeps = {}
): Promise<PullCollabActivityResult> {
  const now = deps.now ?? (() => Date.now())
  const fetchedAt = now()

  const plans = await pullMirror(
    client,
    scope,
    {
      resource: "plans",
      list: (query) => client.listPlans(scope.orgId, query),
      toRow: (plan) => toPlanMirrorRow(plan, fetchedAt),
      replace: replaceCollabPlans,
      merge: mergeCollabPlans,
      count: countCollabPlans,
    },
    now,
    deps.assertCurrent
  )
  const runs = await pullMirror(
    client,
    scope,
    {
      resource: "runs",
      list: (query) => client.listRuns(scope.orgId, query),
      toRow: (run) => toRunMirrorRow(run, fetchedAt),
      replace: replaceCollabRuns,
      merge: mergeCollabRuns,
      count: countCollabRuns,
    },
    now,
    deps.assertCurrent
  )
  return { plans, runs, fetchedAt }
}
