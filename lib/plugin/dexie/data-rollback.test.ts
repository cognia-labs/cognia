/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { CURRENT_SCHEMA } from "@/lib/db/schema"
import { listPluginDataSnapshots } from "@/lib/db/plugin-data-snapshots"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import { applyPluginTables, restorePluginDataSnapshot } from "./bridge"
import { runPluginMigrations } from "./migration-runner"
import {
  assertPackageReadsPluginData,
  assertPluginDataRollbackReady,
  describePluginDataRollback,
  restoreDataTakenSince,
} from "./data-rollback"
import {
  __resetPluginDbManagerForTesting,
  ensureExtraStoresInPluginDb,
  getPluginDbSync,
  readAuthoritativePluginMeta,
} from "./plugin-db-manager"

describe("plugin data rollback", () => {
  let db: Dexie
  let pluginDb: Dexie
  const reshape = async (tx: import("dexie").Transaction) => {
    await tx
      .table("p:items")
      .toCollection()
      .modify((row: { shape: number }) => {
        row.shape += 1
      })
  }
  const migrateTo = (version: number) =>
    runPluginMigrations(pluginDb, "p", version, [{ toVersion: version, upgrade: "reshape" }], {
      reshape,
    })

  beforeEach(async () => {
    db = new Dexie(`data-rollback-${crypto.randomUUID()}`)
    db.version(1).stores({
      pluginDexieMeta: "&pluginId, appliedAt",
      pluginDataSnapshots: CURRENT_SCHEMA.pluginDataSnapshots!,
      pluginDataSnapshotRows: CURRENT_SCHEMA.pluginDataSnapshotRows!,
    })
    await db.open()
    await applyPluginTables(db, "p", { tables: [{ name: "items", schema: "id" }] }, 1)
    // Main DB stays untouched; all plugin tables & snapshots live in dedicated pluginDb.
    expect(db.tables.some((t) => t.name === "p:items")).toBe(false)
    pluginDb = getPluginDbSync(db.name, "p")
    await pluginDb.table("p:items").bulkPut([
      { id: 1, shape: 1 },
      { id: 2, shape: 1 },
    ])
  })
  afterEach(async () => {
    const pName = pluginDatabaseName(db.name, "p")
    __resetPluginDbManagerForTesting()
    db.close()
    await Dexie.delete(db.name)
    await Dexie.delete(pName)
  })

  describe("assertPackageReadsPluginData (L01)", () => {
    it("refuses only a version whose data version is older than the data", async () => {
      await migrateTo(2)
      // A snapshot could bring the data back; that is a rollback's question to ask.
      expect(await listPluginDataSnapshots(pluginDb, "p")).toHaveLength(1)
      await expect(assertPackageReadsPluginData(db, "p", "1.9.0")).rejects.toMatchObject({
        name: "PluginDataVersionError",
      })
      await expect(assertPackageReadsPluginData(db, "p", "2.0.0")).resolves.toBeUndefined()
      await expect(assertPackageReadsPluginData(db, "p", "3.1.0")).resolves.toBeUndefined()
      await expect(assertPackageReadsPluginData(db, "unknown", "0.1.0")).resolves.toBeUndefined()
    })
  })

  describe("describePluginDataRollback", () => {
    it("changes nothing for a version that reads the data as it is", async () => {
      await migrateTo(2)
      await expect(describePluginDataRollback(db, "p", "2.3.0")).resolves.toEqual({
        kind: "none",
      })
      await expect(describePluginDataRollback(db, "unknown", "1.0.0")).resolves.toEqual({
        kind: "none",
      })
    })

    it("names the snapshot and what restoring it replaces", async () => {
      await migrateTo(2)
      await pluginDb.table("p:items").put({ id: 3, shape: 2 })
      const [snapshot] = await listPluginDataSnapshots(pluginDb, "p")
      await expect(describePluginDataRollback(db, "p", "1.4.0")).resolves.toEqual({
        kind: "restore",
        snapshotId: snapshot!.id,
        capturedAt: snapshot!.createdAt,
        dataVersion: 1,
        currentDataVersion: 2,
        currentRows: 3,
        snapshotRows: 2,
      })
    })

    it("says the data cannot be brought back when no snapshot is old enough", async () => {
      await migrateTo(2)
      await expect(describePluginDataRollback(db, "p", "0.9.0")).resolves.toEqual({
        kind: "unavailable",
        currentDataVersion: 2,
        targetDataVersion: 0,
      })
    })
  })

  describe("data still in the main DB (I05)", () => {
    let legacy: Dexie
    const dedicatedName = () => pluginDatabaseName(legacy.name, "p")

    beforeEach(async () => {
      legacy = new Dexie(`data-rollback-legacy-${crypto.randomUUID()}`)
      legacy.version(1).stores({
        pluginDexieMeta: "&pluginId, appliedAt",
        pluginDataSnapshots: CURRENT_SCHEMA.pluginDataSnapshots!,
        pluginDataSnapshotRows: CURRENT_SCHEMA.pluginDataSnapshotRows!,
        "p:items": "id",
      })
      await legacy.open()
      await legacy.table("pluginDexieMeta").put({
        pluginId: "p",
        tableNames: ["p:items"],
        dexieVersion: 1,
        appliedAt: 1,
        appliedMigrationVersion: 2,
      })
      await legacy.table("p:items").put({ id: 1, shape: 2 })
      await legacy.table("pluginDataSnapshots").put({
        id: "s",
        kind: "captured",
        pluginId: "p",
        dataVersion: 1,
        migratedTo: 2,
        createdAt: 123,
        rows: 1,
        bytes: 64,
        tables: [{ name: "p:items", schema: "id", rows: 1, chunks: 1, outboundKeys: false }],
      })
    })
    afterEach(async () => {
      const name = dedicatedName()
      __resetPluginDbManagerForTesting()
      legacy.close()
      await Dexie.delete(legacy.name)
      await Dexie.delete(name)
    })
    const storeChunk = () =>
      legacy
        .table("pluginDataSnapshotRows")
        .put({ snapshotId: "s", table: "p:items", chunk: 0, values: [{ id: 1, shape: 1 }] })
    const needsRestore = expect.objectContaining({
      kind: "restore",
      snapshotId: "s",
      currentDataVersion: 2,
      currentRows: 1,
    })

    it("asks for the same restore again after one that failed on a missing chunk", async () => {
      await expect(describePluginDataRollback(legacy, "p", "1.0.0")).resolves.toEqual(needsRestore)
      await expect(assertPluginDataRollbackReady(legacy, "p", "s")).rejects.toThrow(
        "missing chunk 0 of p:items"
      )
      await expect(restorePluginDataSnapshot(legacy, "p", "s")).rejects.toThrow(
        "missing chunk 0 of p:items"
      )
      // Refused before the dedicated DB was created.
      expect(await Dexie.exists(dedicatedName())).toBe(false)
      await expect(describePluginDataRollback(legacy, "p", "1.0.0")).resolves.toEqual(needsRestore)
    })

    it("asks again after an interruption left an empty dedicated DB, and then restores", async () => {
      await storeChunk()
      await ensureExtraStoresInPluginDb(legacy.name, "p", { "p:items": "id" })
      __resetPluginDbManagerForTesting()
      await expect(describePluginDataRollback(legacy, "p", "1.0.0")).resolves.toEqual(needsRestore)

      await expect(assertPluginDataRollbackReady(legacy, "p", "s")).resolves.toBeUndefined()
      await expect(restorePluginDataSnapshot(legacy, "p", "s")).resolves.toEqual({
        dataVersion: 1,
        rows: 1,
      })
      await expect(describePluginDataRollback(legacy, "p", "1.0.0")).resolves.toEqual({
        kind: "none",
      })
      expect(await getPluginDbSync(legacy.name, "p").table("p:items").toArray()).toEqual([
        { id: 1, shape: 1 },
      ])
    })

    it("reads the main DB while a cutover is still in progress, and restores over its partial copy", async () => {
      await storeChunk()
      const partial = await ensureExtraStoresInPluginDb(legacy.name, "p", { "p:items": "id" })
      await partial.table("pluginDexieMeta").put({
        pluginId: "p",
        tableNames: ["p:items"],
        dexieVersion: 1,
        appliedAt: 1,
        cutoverState: "in_progress",
      })
      // The cutover copies snapshot records before their rows.
      await partial
        .table("pluginDataSnapshots")
        .bulkPut([
          await legacy.table("pluginDataSnapshots").get("s"),
          { ...(await legacy.table("pluginDataSnapshots").get("s")), id: "older", createdAt: 1 },
        ])
      await expect(describePluginDataRollback(legacy, "p", "1.0.0")).resolves.toEqual(needsRestore)
      expect((await readAuthoritativePluginMeta(legacy, "p"))?.appliedMigrationVersion).toBe(2)

      await restorePluginDataSnapshot(legacy, "p", "s")
      const dedicated = getPluginDbSync(legacy.name, "p")
      expect(await dedicated.table("pluginDataSnapshots").count()).toBe(0)
      expect((await readAuthoritativePluginMeta(legacy, "p"))?.appliedMigrationVersion).toBe(1)
    })

    it("does not baseline a pre-ledger plugin whose dedicated DB an interrupted restore left empty", async () => {
      await legacy.table("pluginDexieMeta").put({
        pluginId: "p",
        tableNames: ["p:items"],
        dexieVersion: 1,
        appliedAt: 1,
      })
      await ensureExtraStoresInPluginDb(legacy.name, "p", { "p:items": "id" })
      await applyPluginTables(legacy, "p", { tables: [{ name: "items", schema: "id" }] }, 3)
      // Marked v3 here, the plugin's migrations would never run on its v1 rows.
      expect((await readAuthoritativePluginMeta(legacy, "p"))?.appliedMigrationVersion).toBe(
        undefined
      )
    })
  })

  describe("restoreDataTakenSince", () => {
    it("undoes the migration the failed update ran", async () => {
      const started = Date.now()
      await migrateTo(2)
      await expect(restoreDataTakenSince(db, "p", "1.0.0", started)).resolves.toBe("restored")
      expect(await pluginDb.table("p:items").get(1)).toEqual({ id: 1, shape: 1 })
      expect((await pluginDb.table("pluginDexieMeta").get("p")).appliedMigrationVersion).toBe(1)
    })

    it("never uses a snapshot from before the update started", async () => {
      await migrateTo(2)
      const [snapshot] = await listPluginDataSnapshots(pluginDb, "p")
      await expect(restoreDataTakenSince(db, "p", "1.0.0", snapshot!.createdAt + 1)).resolves.toBe(
        "unavailable"
      )
      expect((await pluginDb.table("pluginDexieMeta").get("p")).appliedMigrationVersion).toBe(2)
    })

    it("does nothing when the restored package reads the data", async () => {
      await expect(restoreDataTakenSince(db, "p", "1.0.0", 0)).resolves.toBe("not-needed")
      expect(await listPluginDataSnapshots(pluginDb, "p")).toEqual([])
    })
  })
})
