/**
 * Collaboration-plane run mirror CRUD — Dexie table `collabRuns` (v198).
 *
 * A read-only cache of what `crates/cognia-collab-server` returns. ADR-0149 §6
 * makes the server authoritative; nothing here is a source of truth and nothing
 * here is edited by the user.
 *
 * Not registered in `lib/sync/handlers/`, for the same reason the other three
 * collaboration mirrors are not: rebuildable from the server in one request.
 *
 * Mechanical module — no network, no gating.
 */

import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"

import type { CollabRunMirrorRow } from "./collab-run-mirror-types"
import { mergeCollabRows, replaceCollabRows, type CollabMirrorScope } from "./collab-mirror-rows"
import { getDb } from "./schema"

/**
 * Which runs to read. A workspace is always named with its org: the server
 * keys a workspace by `(org_id, id)`, so a workspace id alone can name two
 * workspaces in two orgs.
 */
export type CollabRunScope = (
  { orgId?: string; workspaceId?: undefined } | { orgId: string; workspaceId: string }
) & {
  /** Only `queued`/`running` — the "who is working right now" question. */
  activeOnly?: boolean
}

/** Runs the mirror holds, most recently started first. */
export async function listCollabRuns(scope: CollabRunScope = {}): Promise<CollabRunMirrorRow[]> {
  const db = getDb()
  const rows =
    scope.workspaceId !== undefined
      ? await db.collabRuns
          .where("[orgId+workspaceId]")
          .equals([scope.orgId, scope.workspaceId])
          .toArray()
      : scope.orgId
        ? await db.collabRuns.where("orgId").equals(scope.orgId).toArray()
        : await db.collabRuns.toArray()
  return rows
    .filter((row) => !scope.activeOnly || isActiveIssueRunStatus(row.status))
    .sort((left, right) => right.startedAt - left.startedAt || left.id.localeCompare(right.id))
}

export async function getCollabRun(id: string): Promise<CollabRunMirrorRow | undefined> {
  return getDb().collabRuns.get(id)
}

/**
 * Replace one org's (or one workspace's) runs wholesale — same scoping rule as the plan mirror.
 */
export async function replaceCollabRuns(
  scope: CollabMirrorScope,
  rows: readonly CollabRunMirrorRow[]
): Promise<void> {
  await replaceCollabRows(getDb().collabRuns, scope, rows)
}

/** Add or update rows from a pull that named only what changed. */
export async function mergeCollabRuns(rows: readonly CollabRunMirrorRow[]): Promise<void> {
  await mergeCollabRows(getDb().collabRuns, rows)
}

export async function countCollabRuns(orgId: string): Promise<number> {
  return getDb().collabRuns.where("orgId").equals(orgId).count()
}

export async function clearCollabRuns(): Promise<void> {
  await getDb().collabRuns.clear()
}
