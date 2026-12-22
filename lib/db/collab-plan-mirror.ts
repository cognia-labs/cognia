/**
 * Collaboration-plane plan mirror CRUD — Dexie table `collabPlans` (v198).
 *
 * A read-only cache of what `crates/cognia-collab-server` returns. ADR-0149 §6
 * makes the server authoritative; nothing here is a source of truth and nothing
 * here is edited by the user.
 *
 * Not registered in `lib/sync/handlers/`, for the same reason `collabIssues`
 * and `collabOrgWorkspaces` are not: it is rebuildable from the server in one
 * request, and reconciling a cache that can drift costs more than re-fetching
 * it.
 *
 * Mechanical module — no network, no gating.
 */

import type { CollabPlanMirrorRow } from "./collab-plan-mirror-types"
import { mergeCollabRows, replaceCollabRows, type CollabMirrorScope } from "./collab-mirror-rows"
import { getDb } from "./schema"

/**
 * Plans the mirror holds, newest activity first.
 *
 * Sorted in memory rather than by the `updatedAt` index because the panel wants
 * descending order within one workspace, and Dexie would otherwise need a
 * compound index to serve both filters at once for a set this small.
 */
/**
 * Which plans to read. A workspace is always named with its org: the server
 * keys a workspace by `(org_id, id)`, so a workspace id alone can name two
 * workspaces in two orgs.
 */
export type CollabPlanScope =
  { orgId?: string; workspaceId?: undefined } | { orgId: string; workspaceId: string }

export async function listCollabPlans(scope: CollabPlanScope = {}): Promise<CollabPlanMirrorRow[]> {
  const db = getDb()
  const rows =
    scope.workspaceId !== undefined
      ? await db.collabPlans
          .where("[orgId+workspaceId]")
          .equals([scope.orgId, scope.workspaceId])
          .toArray()
      : scope.orgId
        ? await db.collabPlans.where("orgId").equals(scope.orgId).toArray()
        : await db.collabPlans.toArray()
  return rows.sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
  )
}

export async function getCollabPlan(id: string): Promise<CollabPlanMirrorRow | undefined> {
  return getDb().collabPlans.get(id)
}

/**
 * Replace one org's (or one workspace's) plans wholesale.
 *
 * Scoped, so a client that belongs to two never has one pull delete
 * the other's rows. Wholesale within that scope because the server's answer IS
 * the set: a plan it stopped listing is one this person can no longer see, and
 * keeping it would show work they have lost access to.
 */
export async function replaceCollabPlans(
  scope: CollabMirrorScope,
  rows: readonly CollabPlanMirrorRow[]
): Promise<void> {
  await replaceCollabRows(getDb().collabPlans, scope, rows)
}

/** Add or update rows from a pull that named only what changed. */
export async function mergeCollabPlans(rows: readonly CollabPlanMirrorRow[]): Promise<void> {
  await mergeCollabRows(getDb().collabPlans, rows)
}

export async function countCollabPlans(orgId: string): Promise<number> {
  return getDb().collabPlans.where("orgId").equals(orgId).count()
}

export async function clearCollabPlans(): Promise<void> {
  await getDb().collabPlans.clear()
}
