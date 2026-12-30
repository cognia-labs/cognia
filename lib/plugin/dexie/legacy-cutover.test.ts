/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import {
  AccountContentCipher,
  __resetAccountContentCipherForTesting,
  activateAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import {
  createEncryptedContentMiddleware,
  ENCRYPTED_CONTENT_FIELD,
} from "@/lib/db/encrypted-content-middleware"
import { shouldEncryptPluginDbTable } from "@/lib/data-governance/plugin-db-catalog"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import { clearLegacyPluginDataInMainDb, runLegacyPluginCutover } from "./legacy-cutover"
import { CogniaDB, CURRENT_SCHEMA, CURRENT_SCHEMA_VERSION } from "@/lib/db/schema"
import {
  __resetPluginDbManagerForTesting,
  ensurePluginDbSchema,
  PLUGIN_DB_INTERNAL_STORES,
  type PluginLocalMetaRow,
} from "./plugin-db-manager"

function uniqueMainDb(tag: string): string {
  return `cognia-account-acct_${tag}_${Math.random().toString(36).slice(2, 7)}-encrypted-v1`
}

afterEach(() => {
  __resetPluginDbManagerForTesting()
  __resetAccountContentCipherForTesting()
})

describe("legacy-cutover (zero-reopen lazy migration from CogniaDB)", () => {
  it("migrates encrypted ++id rows, outbound-key rows, and ADR-0258 snapshots without closing or bumping mainDb", async () => {
    const mainName = uniqueMainDb("cutover")
    const pluginId = "strix-security"
    const pluginDbName = pluginDatabaseName(mainName, pluginId)
    const cipher = await AccountContentCipher.createForTesting(
      mainName.slice("cognia-account-".length, mainName.indexOf("-encrypted-v1")),
      mainName
    )
    activateAccountContentCipher(cipher)

    // 1. Seed a legacy CogniaDB containing encrypted plugin stores + snapshots + meta.
    const legacyWriter = new Dexie(mainName)
    legacyWriter.use(createEncryptedContentMiddleware(mainName))
    legacyWriter.version(1).stores({
      ...PLUGIN_DB_INTERNAL_STORES,
      "strix-security:findings": "++id, runId, severity",
      "strix-security:blobs": "",
    })
    await legacyWriter.open()
    await legacyWriter.table("strix-security:findings").bulkPut([
      { runId: "r1", severity: "high", detail: "legacy finding alpha" },
      { runId: "r1", severity: "low", detail: "legacy finding beta" },
    ])
    await legacyWriter
      .table("strix-security:blobs")
      .put({ secret: "outbound payload" }, "blob-key-1")
    await legacyWriter.table("pluginDexieMeta").put({
      pluginId,
      tableNames: ["strix-security:findings", "strix-security:blobs"],
      dexieVersion: 1,
      appliedMigrationVersion: 2,
      appliedAt: 100,
    })
    await legacyWriter.table("pluginDataSnapshots").put({
      id: "snap-legacy-1",
      pluginId,
      kind: "captured",
      dataVersion: 1,
      migratedTo: 2,
      createdAt: 90,
      tables: [
        {
          name: "strix-security:findings",
          schema: "++id, runId, severity",
          outboundKeys: false,
          rows: 1,
          chunks: 1,
        },
      ],
      rows: 1,
      bytes: 128,
    })
    await legacyWriter.table("pluginDataSnapshotRows").put({
      snapshotId: "snap-legacy-1",
      table: "strix-security:findings",
      chunk: 0,
      values: [{ id: 1, runId: "r0", severity: "med", detail: "snapshot row secret" }],
    })
    legacyWriter.close()

    // 2. Open mainDb with ONLY static core tables (NO plugin tables declared!), simulating new boot.
    const mainDb = new Dexie(mainName)
    mainDb.use(createEncryptedContentMiddleware(mainName))
    mainDb.version(1).stores({ ...PLUGIN_DB_INTERNAL_STORES })
    await mainDb.open()
    const closeSpy = jest.spyOn(mainDb, "close")
    const vernoBefore = mainDb.verno

    // 3. Open fresh dedicated PluginDexieDB.
    const pluginDb = new Dexie(pluginDbName)
    pluginDb.use(
      createEncryptedContentMiddleware(pluginDbName, {
        shouldEncryptTable: shouldEncryptPluginDbTable,
      })
    )
    pluginDb.version(1).stores({
      ...PLUGIN_DB_INTERNAL_STORES,
      "strix-security:findings": "++id, runId, severity",
      "strix-security:blobs": "",
    })
    await pluginDb.open()

    try {
      const result = await runLegacyPluginCutover({ mainDb, pluginDb, pluginId })

      expect(result).toEqual({
        outcome: "migrated",
        tablesCopied: 2,
        rowsCopied: 3,
        snapshotsCopied: 1,
      })
      // CRITICAL INVARIANT: mainDb was NEVER closed or version-bumped!
      expect(closeSpy).not.toHaveBeenCalled()
      expect(mainDb.isOpen()).toBe(true)
      expect(mainDb.verno).toBe(vernoBefore)

      // Verify decrypted rows & preserved keys in pluginDb.
      const findings = await pluginDb.table("strix-security:findings").orderBy("id").toArray()
      expect(findings).toEqual([
        { id: 1, runId: "r1", severity: "high", detail: "legacy finding alpha" },
        { id: 2, runId: "r1", severity: "low", detail: "legacy finding beta" },
      ])
      expect(await pluginDb.table("strix-security:blobs").get("blob-key-1")).toEqual({
        secret: "outbound payload",
      })

      // Verify raw native storage in pluginDb is encrypted with pluginDbName AAD (zero plaintext!).
      const rawRow = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const tx = pluginDb.backendDB().transaction("strix-security:findings", "readonly")
        const req = tx.objectStore("strix-security:findings").get(1)
        req.onsuccess = () => resolve(req.result as Record<string, unknown>)
        req.onerror = () => reject(req.error)
      })
      expect(rawRow[ENCRYPTED_CONTENT_FIELD]).toBeDefined()
      expect(JSON.stringify(rawRow)).not.toContain("legacy finding alpha")

      // Verify snapshot & authoritative appliedMigrationVersion carried over.
      const localMeta = await pluginDb
        .table<PluginLocalMetaRow, string>("pluginDexieMeta")
        .get(pluginId)
      expect(localMeta).toMatchObject({
        pluginId,
        appliedMigrationVersion: 2,
        cutoverState: "completed",
      })
      const copiedSnaps = await pluginDb.table("pluginDataSnapshots").toArray()
      expect(copiedSnaps).toHaveLength(1)
      expect(await pluginDb.table("pluginDataSnapshotRows").toArray()).toMatchObject([
        {
          snapshotId: "snap-legacy-1",
          values: [{ id: 1, detail: "snapshot row secret" }],
        },
      ])

      // Verify mainDb directory updated & old snapshots pruned, while legacy physical stores stay untouched.
      expect(await mainDb.table("pluginDexieMeta").get(pluginId)).toMatchObject({
        storageBackend: "dedicated-v1",
        dbName: pluginDbName,
      })
      expect(await mainDb.table("pluginDataSnapshots").count()).toBe(0)

      // Second invocation is an O(1) noop.
      const second = await runLegacyPluginCutover({ mainDb, pluginDb, pluginId })
      expect(second.outcome).toBe("noop")
    } finally {
      mainDb.close()
      pluginDb.close()
      await Dexie.delete(mainName)
      await Dexie.delete(pluginDbName)
    }
  })

  it("recovers cleanly after an aborted in_progress cutover and yields between 200-row batches", async () => {
    const mainName = `plain-cutover-${Math.random().toString(36).slice(2)}`
    const pluginId = "cognia-meetings"
    const pluginDbName = pluginDatabaseName(mainName, pluginId)

    const mainDb = new Dexie(mainName)
    mainDb.version(1).stores({
      ...PLUGIN_DB_INTERNAL_STORES,
      "cognia-meetings:segments": "&id",
    })
    await mainDb.open()
    const rows = Array.from({ length: 450 }, (_, i) => ({
      id: `seg-${String(i).padStart(4, "0")}`,
      text: `transcript ${i}`,
    }))
    await mainDb.table("cognia-meetings:segments").bulkPut(rows)

    const pluginDb = new Dexie(pluginDbName)
    pluginDb.version(1).stores({
      ...PLUGIN_DB_INTERNAL_STORES,
      "cognia-meetings:segments": "&id",
    })
    await pluginDb.open()
    // Simulate a previous crash mid-cutover leaving stale partial rows behind.
    await pluginDb.table("cognia-meetings:segments").put({ id: "corrupt-partial", text: "stale" })
    await pluginDb.table("pluginDexieMeta").put({
      pluginId,
      tableNames: ["cognia-meetings:segments"],
      dexieVersion: 1,
      appliedAt: 1,
      cutoverState: "in_progress",
    })

    const yields = jest.fn(async () => {})
    try {
      const result = await runLegacyPluginCutover({
        mainDb,
        pluginDb,
        pluginId,
        yieldBetweenBatches: yields,
      })
      expect(result).toEqual({
        outcome: "migrated",
        tablesCopied: 1,
        rowsCopied: 450,
        snapshotsCopied: 0,
      })
      // 450 rows in 200-row batches yields after batch 1 (200) and batch 2 (400).
      expect(yields).toHaveBeenCalledTimes(2)
      expect(await pluginDb.table("cognia-meetings:segments").count()).toBe(450)
      expect(
        await pluginDb.table("cognia-meetings:segments").get("corrupt-partial")
      ).toBeUndefined()
    } finally {
      mainDb.close()
      pluginDb.close()
      await Dexie.delete(mainName)
      await Dexie.delete(pluginDbName)
    }
  })

  it("discards an interrupted copy even when its source is empty by now", async () => {
    const mainDb = new Dexie(`cutover-emptied-${Math.random().toString(36).slice(2)}`)
    const stores = { ...PLUGIN_DB_INTERNAL_STORES, "demo:items": "&id" }
    mainDb.version(1).stores(stores)
    const pluginDb = new Dexie(pluginDatabaseName(mainDb.name, "demo"))
    pluginDb.version(1).stores(stores)
    await pluginDb.open()
    // The last start copied a row and stopped; the row was deleted since.
    await pluginDb.table("demo:items").put({ id: "stale" })
    await pluginDb.table("pluginDexieMeta").put({
      pluginId: "demo",
      tableNames: ["demo:items"],
      dexieVersion: 1,
      appliedAt: 1,
      cutoverState: "in_progress",
    })
    try {
      await runLegacyPluginCutover({ mainDb, pluginDb, pluginId: "demo" })
      expect(await pluginDb.table("demo:items").count()).toBe(0)
      expect(await pluginDb.table("pluginDexieMeta").get("demo")).toMatchObject({
        cutoverState: "completed",
      })
    } finally {
      await pluginDb.delete()
      await mainDb.delete()
    }
  })

  it("checks the original scope after opening the database and before clearing a native store", async () => {
    const mainDb = new Dexie(uniqueMainDb("scope"))
    mainDb.version(1).stores({ "switch:items": "&id" })
    await mainDb.open()
    await mainDb.table("switch:items").put({ id: "saved" })
    mainDb.close()
    let active = true
    try {
      const pending = clearLegacyPluginDataInMainDb(mainDb, "switch", () => {
        if (!active) throw new Error("scope changed")
      })
      active = false
      await expect(pending).rejects.toThrow("scope changed")
      expect(await mainDb.table("switch:items").count()).toBe(1)
    } finally {
      await mainDb.delete()
    }
  })

  it("rolls back a native legacy clear queued behind another transaction after a target switch", async () => {
    const mainDb = new Dexie(uniqueMainDb("queued"))
    mainDb.version(1).stores({ "switch:items": "&id" })
    await mainDb.open()
    await mainDb.table("switch:items").put({ id: "saved" })
    let active = true
    try {
      const prior = mainDb.backendDB().transaction("switch:items", "readwrite")
      prior.objectStore("switch:items").count().onsuccess = () => {
        active = false
      }
      const pending = clearLegacyPluginDataInMainDb(mainDb, "switch", () => {
        if (!active) throw new Error("scope changed")
      })
      await expect(pending).rejects.toThrow("scope changed")
      expect(await mainDb.table("switch:items").count()).toBe(1)
    } finally {
      await mainDb.delete()
    }
  })

  it("clears untouched legacy stores and snapshots in mainDb without reopening mainDb", async () => {
    const mainName = `clear-legacy-${Math.random().toString(36).slice(2)}`
    const pluginId = "sre-agent"
    const setup = new Dexie(mainName)
    setup.version(1).stores({
      ...PLUGIN_DB_INTERNAL_STORES,
      "sre-agent:incidents": "&id",
    })
    await setup.open()
    await setup.table("sre-agent:incidents").put({ id: "inc-1", title: "outage" })
    await setup.table("pluginDataSnapshots").put({
      id: "snap-1",
      pluginId,
      kind: "skipped",
      dataVersion: 1,
      migratedTo: 2,
      createdAt: 10,
      reason: "insufficient-space",
    })
    setup.close()

    const mainDb = new Dexie(mainName)
    mainDb.version(1).stores({ ...PLUGIN_DB_INTERNAL_STORES })
    await mainDb.open()
    const closeSpy = jest.spyOn(mainDb, "close")

    try {
      const cleared = await clearLegacyPluginDataInMainDb(mainDb, pluginId)
      expect(cleared).toEqual(["sre-agent:incidents"])
      expect(closeSpy).not.toHaveBeenCalled()
      expect(await mainDb.table("pluginDataSnapshots").count()).toBe(0)

      // Native store is physically empty so future cutover cannot resurrect inc-1.
      const remaining = await new Promise<number>((resolve, reject) => {
        const tx = mainDb.backendDB().transaction("sre-agent:incidents", "readonly")
        const req = tx.objectStore("sre-agent:incidents").count()
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      expect(remaining).toBe(0)
    } finally {
      mainDb.close()
      await Dexie.delete(mainName)
    }
  })
})

describe("a plugin that was still in CogniaDB when the core schema moved on", () => {
  it("keeps its rows through the upgrade and brings them into its own database", async () => {
    const mainName = `cutover-upgrade-${Math.random().toString(36).slice(2)}`
    const pluginId = "sre-agent"
    const table = `${pluginId}:incidents`
    const manifest = { tables: [{ name: "incidents", schema: "&id, status" }] }
    const core = Object.fromEntries(
      Object.entries(CURRENT_SCHEMA).filter((entry): entry is [string, string] => entry[1] !== null)
    )
    const older = new Dexie(mainName)
    older.version(CURRENT_SCHEMA_VERSION - 2).stores({ ...core, [table]: "&id, status" })
    await older.open()
    await older.table(table).put({ id: "inc-1", status: "open" })
    await older.table("pluginDexieMeta").put({
      pluginId,
      tableNames: [table],
      dexieVersion: 1,
      appliedMigrationVersion: 1,
      appliedAt: 1,
    })
    older.close()

    // The plugin is disabled on the first start after the update.
    const firstStart = new CogniaDB(mainName)
    await firstStart.open()
    firstStart.close()

    const main = new CogniaDB(mainName)
    try {
      const pluginDb = await ensurePluginDbSchema(main, pluginId, manifest, { currentVersion: 1 })
      expect(await pluginDb.table(table).toArray()).toEqual([{ id: "inc-1", status: "open" }])
      expect(await pluginDb.table("pluginDexieMeta").get(pluginId)).toMatchObject({
        cutoverState: "completed",
        appliedMigrationVersion: 1,
      })
    } finally {
      __resetPluginDbManagerForTesting()
      main.close()
      await Dexie.delete(pluginDatabaseName(mainName, pluginId))
      await Dexie.delete(mainName)
    }
  })
})
