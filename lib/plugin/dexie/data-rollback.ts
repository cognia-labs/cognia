/**
 * What rolling a plugin's package back means for its data (ADR-0258).
 *
 * A package can only run on data at or below its own data version (its
 * major version). Going back past a data migration therefore needs the
 * snapshot taken before that migration:
 *
 * - an explicit rollback asks the user first, because restoring discards
 *   whatever the plugin saved since the snapshot ({@link describePluginDataRollback});
 * - a failed update undoes its own migration without asking, from a snapshot
 *   taken during that update ({@link restoreDataTakenSince});
 * - without a snapshot, nothing is restored and the older package still
 *   refuses the data (`PluginDataVersionError`);
 * - any other way of putting an older package in place is refused before the
 *   package that can read the data is replaced
 *   ({@link assertPackageReadsPluginData}).
 */
import type Dexie from "dexie"
import { listPluginDataSnapshots } from "@/lib/db/plugin-data-snapshots"
import { restorePluginDataSnapshot } from "./bridge"
import {
  assertPluginDataSnapshotComplete,
  pluginDataVersionOf,
  selectRestoreSnapshot,
} from "./data-snapshots"
import { assertPluginDataVersion } from "./migration-runner"
import { resolvePluginDataDb } from "./plugin-db-manager"

type DexieSource = Dexie | (() => Dexie)

const resolveDb = (source: DexieSource): Dexie => (typeof source === "function" ? source() : source)

export type PluginDataRollback =
  /** The target package can read the data as it is. */
  | { kind: "none" }
  /** The data goes back to a snapshot; what the plugin saved since is discarded. */
  | {
      kind: "restore"
      snapshotId: string
      /** When the snapshot was taken; everything saved after it is lost. */
      capturedAt: number
      /** The data version the snapshot holds. */
      dataVersion: number
      /** The data version now. */
      currentDataVersion: number
      /** Rows the plugin has now, all of which are replaced. */
      currentRows: number
      /** Rows the snapshot puts back. */
      snapshotRows: number
    }
  /** The data is newer than the target can read and no snapshot can bring it back. */
  | { kind: "unavailable"; currentDataVersion: number; targetDataVersion: number }

/**
 * A rollback that would discard data was not confirmed for this snapshot.
 * Thrown before anything is touched.
 */
export class PluginDataRestoreUnconfirmedError extends Error {
  constructor(
    readonly pluginId: string,
    readonly snapshotId: string
  ) {
    super(
      `Rolling back plugin "${pluginId}" restores its data from snapshot ${snapshotId} ` +
        `and discards what it saved since; confirm that first`
    )
    this.name = "PluginDataRestoreUnconfirmedError"
  }
}

async function countNativeStore(idb: IDBDatabase, storeName: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction([storeName], "readonly")
    const req = tx.objectStore(storeName).count()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error(`Counting ${storeName} failed`))
  })
}

async function countRows(db: Dexie, tableNames: readonly string[]): Promise<number> {
  if (!db.isOpen()) await db.open()
  const live = new Set(db.tables.map((table) => table.name))
  const physical = new Set(Array.from(db.backendDB().objectStoreNames))
  let total = 0
  for (const name of tableNames) {
    if (live.has(name)) {
      total += await db.table(name).count()
    } else if (physical.has(name)) {
      // Pre-cutover legacy stores in CogniaDB are physical-only; count via a
      // readonly native IDB transaction without reopening CogniaDB.
      total += await countNativeStore(db.backendDB(), name)
    }
  }
  return total
}

/**
 * Refuse `packageVersion` of a plugin whose data is already newer, whether or
 * not a snapshot could bring the data back: only a rollback asks the user
 * about that ({@link describePluginDataRollback}). Throws `PluginDataVersionError`.
 */
export async function assertPackageReadsPluginData(
  dbSource: DexieSource,
  pluginId: string,
  packageVersion: string
): Promise<void> {
  const { meta } = await resolvePluginDataDb(resolveDb(dbSource), pluginId)
  assertPluginDataVersion(
    pluginId,
    pluginDataVersionOf(packageVersion),
    meta?.appliedMigrationVersion
  )
}

/** What moving `pluginId`'s package to `targetVersion` does to its data. */
export async function describePluginDataRollback(
  dbSource: DexieSource,
  pluginId: string,
  targetVersion: string
): Promise<PluginDataRollback> {
  const { db, meta } = await resolvePluginDataDb(resolveDb(dbSource), pluginId)
  const current = meta?.appliedMigrationVersion
  const target = pluginDataVersionOf(targetVersion)
  if (!meta || current === undefined || !Number.isFinite(target) || target >= current) {
    return { kind: "none" }
  }
  const snapshot = selectRestoreSnapshot(await listPluginDataSnapshots(db, pluginId), target)
  if (!snapshot) {
    return { kind: "unavailable", currentDataVersion: current, targetDataVersion: target }
  }
  return {
    kind: "restore",
    snapshotId: snapshot.id,
    capturedAt: snapshot.createdAt,
    dataVersion: snapshot.dataVersion,
    currentDataVersion: current,
    currentRows: await countRows(db, meta.tableNames),
    snapshotRows: snapshot.rows,
  }
}

/**
 * Refuse a rollback whose snapshot can no longer be read back in full, before
 * the package it belongs to is touched.
 */
export async function assertPluginDataRollbackReady(
  dbSource: DexieSource,
  pluginId: string,
  snapshotId: string
): Promise<void> {
  const { db } = await resolvePluginDataDb(resolveDb(dbSource), pluginId)
  await assertPluginDataSnapshotComplete(db, pluginId, snapshotId)
}

/**
 * After a failed update put the previous package back, undo the data
 * migration that update ran, from the snapshot it took (`since` is when the
 * update started). Earlier snapshots are never used here: restoring one would
 * discard data the user did not agree to lose.
 */
export async function restoreDataTakenSince(
  dbSource: DexieSource,
  pluginId: string,
  packageVersion: string,
  since: number
): Promise<"not-needed" | "restored" | "unavailable"> {
  const { db, meta } = await resolvePluginDataDb(resolveDb(dbSource), pluginId)
  const target = pluginDataVersionOf(packageVersion)
  const current = meta?.appliedMigrationVersion
  if (current === undefined || !Number.isFinite(target) || current <= target) return "not-needed"
  const records = await listPluginDataSnapshots(db, pluginId)
  const snapshot = selectRestoreSnapshot(
    records.filter((record) => record.createdAt >= since),
    target
  )
  if (!snapshot) return "unavailable"
  await restorePluginDataSnapshot(dbSource, pluginId, snapshot.id)
  return "restored"
}
