import { getDb, type PluginDexieMeta as CorePluginDexieMeta } from "@/lib/db/schema"
import type Dexie from "dexie"
import {
  readAuthoritativePluginMeta,
  resolvePluginDataDb,
  type PluginLocalMetaRow,
} from "./plugin-db-manager"

/** Unindexed ledger fields on the directory / local meta row; no core schema change. */
export interface PluginDexieMeta extends CorePluginDexieMeta {
  schemaFingerprint?: string
  appliedMigrationVersion?: number
  retiredTables?: Record<string, number>
  storageBackend?: "legacy-shared" | "dedicated-v1"
  dbName?: string
  cutoverCompletedAt?: number
}

/**
 * Read a plugin's authoritative metadata from its dedicated `PluginDexieDB`,
 * falling back to `CogniaDB.pluginDexieMeta` until its cutover has completed.
 */
export async function getPluginDexieMeta(pluginId: string): Promise<PluginDexieMeta | undefined> {
  return readAuthoritativePluginMeta(getDb() as unknown as Dexie, pluginId)
}

/**
 * Establish a known legacy baseline without creating a registration or
 * advancing an existing ledger. Writes to whichever DB holds the plugin's data.
 */
export async function baselinePluginMigrationVersion(
  db: Dexie,
  pluginId: string,
  version: number
): Promise<number | undefined> {
  const { db: targetDb } = await resolvePluginDataDb(db, pluginId)
  const table = targetDb.table<PluginLocalMetaRow, string>("pluginDexieMeta")
  return targetDb.transaction("rw", table, async () => {
    const current = await table.get(pluginId)
    if (!current) return undefined
    if (current.appliedMigrationVersion !== undefined) return current.appliedMigrationVersion
    await table.put({ ...current, appliedMigrationVersion: version })
    return version
  })
}

export async function putPluginDexiaMeta(row: PluginDexieMeta): Promise<void> {
  const db = getDb()
  const table = db.table<PluginDexieMeta, string>("pluginDexieMeta")
  await db.transaction("rw", table, async () => {
    const current = await table.get(row.pluginId)
    // Never roll the ledger back with a stale snapshot.
    const next = { ...current, ...row }
    if (current?.appliedMigrationVersion !== undefined) {
      next.appliedMigrationVersion = Math.max(
        current.appliedMigrationVersion,
        row.appliedMigrationVersion ?? 0
      )
    }
    await table.put(next)
  })
}

export async function deletePluginDexiaMeta(pluginId: string): Promise<void> {
  await getDb().pluginDexieMeta.delete(pluginId)
}

export async function getAllPluginDexiaMeta(): Promise<PluginDexieMeta[]> {
  return getDb().pluginDexieMeta.toArray()
}
