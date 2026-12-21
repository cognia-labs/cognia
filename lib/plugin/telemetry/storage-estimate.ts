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
import { getActiveAccountContentCipher } from "@/lib/accounts/content-cipher"
import { decryptStoredRow } from "@/lib/db/encrypted-content-middleware"
import { getDb } from "@/lib/db/schema"
import { listPluginDataSnapshots } from "@/lib/db/plugin-data-snapshots"
import { getPluginDexieMeta } from "@/lib/plugin/dexie/meta"
import { estimatePluginTableBytes, extrapolateRowBytes } from "@/lib/plugin/dexie/data-snapshots"
import {
  openExistingPluginDb,
  readAuthoritativePluginMeta,
} from "@/lib/plugin/dexie/plugin-db-manager"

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

async function estimateNativeStoreBytes(
  db: Dexie,
  storeName: string
): Promise<{ rows: number; estimatedBytes: number }> {
  const idb = db.backendDB()
  const rows = await new Promise<number>((resolve, reject) => {
    const tx = idb.transaction([storeName], "readonly")
    const req = tx.objectStore(storeName).count()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error(`Counting ${storeName} failed`))
  })
  if (rows === 0) return { rows: 0, estimatedBytes: 0 }
  const rawSample = await new Promise<Array<{ key: IDBValidKey; value: unknown }>>(
    (resolve, reject) => {
      const tx = idb.transaction([storeName], "readonly")
      const req = tx.objectStore(storeName).openCursor()
      const entries: Array<{ key: IDBValidKey; value: unknown }> = []
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor || entries.length >= SAMPLE_ROWS) {
          resolve(entries)
          return
        }
        entries.push({ key: cursor.primaryKey, value: cursor.value })
        cursor.continue()
      }
      req.onerror = () => reject(req.error ?? new Error(`Sampling ${storeName} failed`))
    }
  )
  const cipher = db.name?.startsWith("cognia-account-")
    ? getActiveAccountContentCipher(db.name)
    : null
  const sample = cipher
    ? await Promise.all(
        rawSample.map((entry) => decryptStoredRow(cipher, storeName, entry.value, entry.key))
      )
    : rawSample.map((entry) => entry.value)
  return { rows, estimatedBytes: extrapolateRowBytes(sample, rows) }
}

/** The plugin's declared tables and the host's rows about it, with estimated sizes. */
export async function estimatePluginStorage(
  pluginId: string,
  db: Dexie = getDb()
): Promise<PluginStorageEstimate> {
  if (!db.isOpen()) await db.open()
  const meta =
    (await readAuthoritativePluginMeta(db, pluginId)) ?? (await getPluginDexieMeta(pluginId))
  const dedicated = await openExistingPluginDb(db.name, pluginId)
  const pluginDataDb = dedicated ?? db
  if (!pluginDataDb.isOpen()) await pluginDataDb.open()

  const declared = new Set(pluginDataDb.tables.map((table) => table.name))
  const physical = new Set(Array.from(pluginDataDb.backendDB().objectStoreNames))
  const tables: PluginStorageTableEstimate[] = []
  const unavailableTables: string[] = []

  for (const name of meta?.tableNames ?? []) {
    if (declared.has(name)) {
      tables.push({
        table: name,
        kind: "plugin",
        ...(await estimatePluginTableBytes(pluginDataDb, name)),
      })
    } else if (physical.has(name)) {
      if (!dedicated && typeof pluginDataDb.backendDB().transaction === "function") {
        // Pre-cutover legacy store in CogniaDB: estimate via readonly native IDB
        // cursor without reopening CogniaDB.
        try {
          tables.push({
            table: name,
            kind: "plugin",
            ...(await estimateNativeStoreBytes(pluginDataDb, name)),
          })
        } catch {
          unavailableTables.push(name)
        }
      } else {
        unavailableTables.push(name)
      }
    }
  }

  const byPlugin = (table: string) => () => db.table(table).where("pluginId").equals(pluginId)
  for (const table of ["pluginTelemetry", "pluginAuditLog", "pluginAnalytics"] as const) {
    tables.push({ table, kind: "host", ...(await estimateCollection(byPlugin(table))) })
  }

  const snapshotDb = dedicated ?? db
  const snapshots = await listPluginDataSnapshots(snapshotDb, pluginId)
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
          snapshotDb.table("pluginDataSnapshotRows").where("snapshotId").anyOf(snapshotIds)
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
