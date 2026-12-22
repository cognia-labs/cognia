/**
 * Collaboration-plane workspace mirror CRUD — Dexie table `collabOrgWorkspaces`
 * (v270; `collabWorkspaces` from v197 until it was re-keyed).
 *
 * # Keyed by org and workspace
 *
 * The server keys a workspace by `(org_id, id)`, and the id is the creator's
 * local `projectId` (ADR-0149 §1), so two orgs can each hold a workspace with
 * the same id while one person belongs to both. Every read here therefore
 * names the org; a lookup by workspace id alone would answer with whichever
 * org's row happened to be written last.
 *
 * A read-only cache of what `crates/cognia-collab-server` returns. ADR-0149 §6
 * makes the server authoritative; nothing here is a source of truth and nothing
 * here is edited by the user.
 *
 * Not registered in `lib/sync/handlers/`, for the same reason `collabIssues`
 * is not: it is rebuildable from the server in one request, and reconciling a
 * cache that can drift costs more than re-fetching it.
 *
 * Mechanical module — no network, no gating.
 */

import Dexie from "dexie"

import type { CollabWorkspaceMirrorRow } from "./collab-workspace-mirror-types"
import { getDb } from "./schema"

export async function listCollabWorkspaces(orgId?: string): Promise<CollabWorkspaceMirrorRow[]> {
  const db = getDb()
  const rows =
    orgId === undefined
      ? await db.collabOrgWorkspaces.toArray()
      : await db.collabOrgWorkspaces.where("orgId").equals(orgId).toArray()
  return rows.sort(
    (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
  )
}

export async function getCollabWorkspace(
  orgId: string,
  id: string
): Promise<CollabWorkspaceMirrorRow | undefined> {
  return getDb().collabOrgWorkspaces.get([orgId, id])
}

/**
 * Replace one org's workspaces wholesale.
 *
 * Scoped to the org, so a client that belongs to two never has one pull delete
 * the other's rows. Wholesale within that scope because the server's answer IS
 * the set: a workspace it stopped listing is one this person can no longer
 * see, and keeping it would show access that no longer exists.
 */
export async function replaceCollabWorkspaces(
  orgId: string,
  rows: readonly CollabWorkspaceMirrorRow[]
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.collabOrgWorkspaces, async () => {
    const stale = await db.collabOrgWorkspaces.where("orgId").equals(orgId).primaryKeys()
    if (stale.length > 0) await db.collabOrgWorkspaces.bulkDelete(stale)
    if (rows.length > 0) await db.collabOrgWorkspaces.bulkPut([...rows])
  })
}

/**
 * Forget every mirrored workspace of an org outside `visible`, with the issues,
 * plans and runs filed under it. A row is hidden the moment its workspace is,
 * whether or not the listing that would have dropped it can be read.
 */
export async function pruneCollabWorkspaces(
  orgId: string,
  visible: ReadonlySet<string>
): Promise<void> {
  const db = getDb()
  const rowTables = [db.collabIssues, db.collabPlans, db.collabRuns]
  await db.transaction("rw", [db.collabOrgWorkspaces, ...rowTables], async () => {
    const listed = await db.collabOrgWorkspaces.where("orgId").equals(orgId).primaryKeys()
    const hidden = listed.filter(([, id]) => !visible.has(id))
    if (hidden.length > 0) await db.collabOrgWorkspaces.bulkDelete(hidden)
    for (const table of rowTables) {
      // One index entry per workspace: unchanged access reads no row.
      const held = (await table
        .where("[orgId+workspaceId]")
        .between([orgId, Dexie.minKey], [orgId, Dexie.maxKey])
        .uniqueKeys()) as unknown as [string, string][]
      const gone = held.filter(([, workspaceId]) => !visible.has(workspaceId))
      if (gone.length > 0) await table.where("[orgId+workspaceId]").anyOf(gone).delete()
    }
  })
}

/** Forget one workspace the server refused to show this person, and what it held. */
export async function removeCollabWorkspace(orgId: string, id: string): Promise<void> {
  const db = getDb()
  const rowTables = [db.collabIssues, db.collabPlans, db.collabRuns]
  await db.transaction("rw", [db.collabOrgWorkspaces, ...rowTables], async () => {
    await db.collabOrgWorkspaces.delete([orgId, id])
    for (const table of rowTables) {
      await table.where("[orgId+workspaceId]").equals([orgId, id]).delete()
    }
  })
}
