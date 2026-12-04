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

/** Forget one workspace the server refused to show this person (F35). */
export async function removeCollabWorkspace(orgId: string, id: string): Promise<void> {
  await getDb().collabOrgWorkspaces.delete([orgId, id])
}
