/** @jest-environment jsdom */
/**
 * Integration test: isolated per-plugin Dexie database persistence & cross-plugin isolation.
 *
 * Verifies that plugin data persists across app restarts (close/evict/reopen)
 * inside each plugin's dedicated sibling IndexedDB, while the main CogniaDB
 * stays completely static (never closed or version-bumped).
 */

import "fake-indexeddb/auto"
import Dexie from "dexie"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import { applyPluginTables } from "./bridge"
import {
  __resetPluginDbManagerForTesting,
  closeAllPluginDbsForMain,
  getPluginDbSync,
  openExistingPluginDb,
} from "./plugin-db-manager"

afterEach(() => {
  __resetPluginDbManagerForTesting()
})

describe("plugin Dexie table persistence", () => {
  it("persists plugin rows across full restart without closing or bumping main DB", async () => {
    const dbName = `test-persist-${Math.random().toString(36).slice(2)}`
    const mainDb = new Dexie(dbName)
    mainDb.version(1).stores({ pluginDexieMeta: "&pluginId, appliedAt" })
    await mainDb.open()
    const mainCloseSpy = jest.spyOn(mainDb, "close")
    const pluginDbName = pluginDatabaseName(dbName, "github-delivery")

    try {
      await applyPluginTables(mainDb, "github-delivery", {
        tables: [{ name: "repos", schema: "++id, fullName" }],
      })
      expect(mainCloseSpy).not.toHaveBeenCalled()
      expect(mainDb.verno).toBe(1)

      const pluginDb = getPluginDbSync(dbName, "github-delivery")
      await pluginDb.table("github-delivery:repos").add({ fullName: "octocat/hello" })

      // Simulate app restart: close & evict all handles.
      closeAllPluginDbsForMain(dbName)
      const reopened = await openExistingPluginDb(dbName, "github-delivery")
      expect(reopened).not.toBeNull()

      const rows = await reopened!.table("github-delivery:repos").toArray()
      expect(rows).toHaveLength(1)
      expect(rows[0].fullName).toBe("octocat/hello")
    } finally {
      closeAllPluginDbsForMain(dbName)
      mainDb.close()
      await Dexie.delete(dbName)
      await Dexie.delete(pluginDbName)
    }
  })

  it("isolates two plugins into separate physical IndexedDB databases", async () => {
    const dbName = `test-isolate-${Math.random().toString(36).slice(2)}`
    const mainDb = new Dexie(dbName)
    mainDb.version(1).stores({ pluginDexieMeta: "&pluginId, appliedAt" })
    await mainDb.open()
    const dbNameA = pluginDatabaseName(dbName, "plugin-a")
    const dbNameB = pluginDatabaseName(dbName, "plugin-b")

    try {
      await applyPluginTables(mainDb, "plugin-a", { tables: [{ name: "items", schema: "++id" }] })
      await applyPluginTables(mainDb, "plugin-b", {
        tables: [{ name: "items", schema: "++id, name" }],
      })

      const dbA = getPluginDbSync(dbName, "plugin-a")
      const dbB = getPluginDbSync(dbName, "plugin-b")
      expect(dbA.name).toBe(dbNameA)
      expect(dbB.name).toBe(dbNameB)
      expect(dbA.name).not.toBe(dbB.name)

      await dbA.table("plugin-a:items").add({ id: 1 })
      await dbB.table("plugin-b:items").add({ id: 1, name: "b-item" })

      expect(await dbA.table("plugin-a:items").toArray()).toHaveLength(1)
      const bRows = await dbB.table("plugin-b:items").toArray()
      expect(bRows).toHaveLength(1)
      expect(bRows[0].name).toBe("b-item")
      // Neither plugin's store exists inside the main DB.
      expect(mainDb.tables.some((t) => t.name.includes(":"))).toBe(false)
    } finally {
      closeAllPluginDbsForMain(dbName)
      mainDb.close()
      await Dexie.delete(dbName)
      await Dexie.delete(dbNameA)
      await Dexie.delete(dbNameB)
    }
  })
})
