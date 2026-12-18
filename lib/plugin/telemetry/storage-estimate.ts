/**
 * What a plugin keeps in this account's database, for the plugin detail Data
 * tab's storage composition.
 *
 * Two kinds of rows: the tables the plugin declared (`<pluginId>:<table>`,
 * listed in its `pluginDexieMeta` row), and the rows the host keeps about it —
 * telemetry rollups, the permission audit trail, analytics counters and the
 * data snapshots taken before its migrations. Sizes are estimates: a count
 * plus the mean structured-clone size of a sample
 * (`lib/plugin/dexie/data-snapshots.ts`), measured on decrypted values, so
 * the at-rest envelope of an encrypted table is not included.
 *
 * A declared table the live schema no longer addresses (its plugin stopped
 * declaring it and the app restarted since) cannot be read through Dexie; it
 * is listed under `unavailableTables` rather than counted as empty.
 */

import type Dexie from "dexie"
import type { Collection } from "dexie"
import { getDb } from "@/lib/db/schema"
import { listPluginDataSnapshots } from "@/lib/db/plugin-data-snapshots"
import { getPluginDexieMeta } from "@/lib/plugin/dexie/meta"
import { estimatePluginTableBytes, extrapolateRowBytes } from "@/lib/plugin/dexie/data-snapshots"

/** Rows sampled per host table to estimate its size. */
const SAMPLE_ROWS = 100

export type PluginStorageTableKind = "plugin" | "host"

export interface PluginStorageTableEstimate {
  /** Store name: the namespaced plugin table, or the host table holding rows about it. */
  table: string
  kind: PluginStorageTableKind
  rows: number
  estimatedBytes: number
}

export interface PluginStorageEstimate {
  pluginId: string
  /** Largest first. Tables with no rows are kept so the composition lists every store. */
  tables: PluginStorageTableEstimate[]
  totalRows: number
  totalBytes: number
  /** Declared tables present on disk but not addressable until the plugin declares them again. */
  unavailableTables: string[]
}

async function estimateCollection<T>(
  collection: () => Collection<T, unknown>
): Promise<{ rows: number; estimatedBytes: number }> {
  const rows = await collection().count()
  if (rows === 0) return { rows, estimatedBytes: 0 }
  const sample = await collection().limit(SAMPLE_ROWS).toArray()
  return { rows, estimatedBytes: extrapolateRowBytes(sample, rows) }
}

/** The plugin's declared tables and the host's rows about it, with estimated sizes. */
export async function estimatePluginStorage(
  pluginId: string,
  db: Dexie = getDb()
): Promise<PluginStorageEstimate> {
  const meta = await getPluginDexieMeta(pluginId)
  if (!db.isOpen()) await db.open()
  const declared = new Set(db.tables.map((table) => table.name))
  const physical = new Set(Array.from(db.backendDB().objectStoreNames))
  const tables: PluginStorageTableEstimate[] = []
  const unavailableTables: string[] = []

  for (const name of meta?.tableNames ?? []) {
    if (declared.has(name)) {
      tables.push({ table: name, kind: "plugin", ...(await estimatePluginTableBytes(db, name)) })
    } else if (physical.has(name)) {
      unavailableTables.push(name)
    }
  }

  const byPlugin = (table: string) => () => db.table(table).where("pluginId").equals(pluginId)
  for (const table of ["pluginTelemetry", "pluginAuditLog", "pluginAnalytics"] as const) {
    tables.push({ table, kind: "host", ...(await estimateCollection(byPlugin(table))) })
  }

  const snapshots = await listPluginDataSnapshots(db, pluginId)
  const snapshotIds = snapshots.map((snapshot) => snapshot.id)
  tables.push({
    table: "pluginDataSnapshots",
    kind: "host",
    rows: snapshots.length,
    estimatedBytes: extrapolateRowBytes(snapshots, snapshots.length),
  })
  tables.push({
    table: "pluginDataSnapshotRows",
    kind: "host",
    ...(snapshotIds.length === 0
      ? { rows: 0, estimatedBytes: 0 }
      : await estimateCollection(() =>
          db.table("pluginDataSnapshotRows").where("snapshotId").anyOf(snapshotIds)
        )),
  })

  tables.sort(
    (a, b) =>
      b.estimatedBytes - a.estimatedBytes || b.rows - a.rows || a.table.localeCompare(b.table)
  )
  return {
    pluginId,
    tables,
    totalRows: tables.reduce((sum, entry) => sum + entry.rows, 0),
    totalBytes: tables.reduce((sum, entry) => sum + entry.estimatedBytes, 0),
    unavailableTables: unavailableTables.sort(),
  }
}
