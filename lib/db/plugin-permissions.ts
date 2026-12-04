// A person's standing decisions about plugin permissions (`pluginPermissions`).
//
// One row per (pluginId, permission) in the account database: the tier the
// person chose and whether they revoked it. The composite primary key
// `[pluginId+permission]` keeps one decision per pair. A row that carries no
// decision (default tier, not revoked) is deleted rather than stored.

import type { PluginPermissionRow } from "./plugin-types"
import { getDb } from "./schema"

function carriesDecision(row: Pick<PluginPermissionRow, "decision" | "revoked">): boolean {
  return row.decision !== "default" || row.revoked === true
}

export async function listPermissionDecisions(pluginId: string): Promise<PluginPermissionRow[]> {
  return getDb().pluginPermissions.where("pluginId").equals(pluginId).toArray()
}

export async function listAllPermissionDecisions(): Promise<PluginPermissionRow[]> {
  return getDb().pluginPermissions.toArray()
}

/**
 * Record one decision. A decision equal to the host default (default tier,
 * not revoked) removes the row, so the table only holds what a person chose.
 */
export async function putPermissionDecision(
  row: Omit<PluginPermissionRow, "grantedAt"> & { grantedAt?: number }
): Promise<void> {
  const table = getDb().pluginPermissions
  if (!carriesDecision(row)) {
    await table.delete([row.pluginId, row.permission])
    return
  }
  const stored: PluginPermissionRow = {
    pluginId: row.pluginId,
    permission: row.permission,
    decision: row.decision,
    ...(row.revoked ? { revoked: true } : {}),
    ...(row.grantedBy ? { grantedBy: row.grantedBy } : {}),
    grantedAt: row.grantedAt ?? Date.now(),
  }
  await table.put(stored)
}

/** Replace a plugin's decisions wholesale (restoring a snapshot taken before a failed install). */
export async function replacePermissionDecisions(
  pluginId: string,
  rows: readonly PluginPermissionRow[]
): Promise<void> {
  const db = getDb()
  const kept = rows.filter((row) => row.pluginId === pluginId && carriesDecision(row))
  await db.transaction("rw", db.pluginPermissions, async () => {
    await db.pluginPermissions.where("pluginId").equals(pluginId).delete()
    if (kept.length > 0) await db.pluginPermissions.bulkPut(kept)
  })
}

/** Drop every decision for a plugin; uninstalling it starts the next install fresh. */
export async function deletePermissionDecisions(pluginId: string): Promise<void> {
  await getDb().pluginPermissions.where("pluginId").equals(pluginId).delete()
}
