/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import {
  __resetPluginDbManagerForTesting,
  closeAllPluginDbsForMain,
  deleteDedicatedPluginDb,
  ensurePluginDbSchema,
  getPluginDbSync,
  openExistingPluginDb,
  PLUGIN_DB_INTERNAL_STORES,
  readAuthoritativePluginMeta,
} from "./plugin-db-manager"

function uniqueMain(tag: string): string {
  return `plugin-mgr-${tag}-${Math.random().toString(36).slice(2, 8)}`
}

afterEach(() => {
  __resetPluginDbManagerForTesting()
})

describe("plugin-db-manager", () => {
  it("creates an isolated v1 plugin DB without closing or bumping mainDb, and bumps only itself on schema change", async () => {
    const mainName = uniqueMain("iso")
    const mainDb = new Dexie(mainName)
    mainDb.version(1).stores({ ...PLUGIN_DB_INTERNAL_STORES })
    await mainDb.open()
    const mainCloseSpy = jest.spyOn(mainDb, "close")

    const pluginDbName = pluginDatabaseName(mainName, "sre-agent")
    try {
      const db1 = await ensurePluginDbSchema(
        mainDb,
        "sre-agent",
        { tables: [{ name: "incidents", schema: "&id, status" }] },
        { currentVersion: 1 }
      )
      expect(db1.name).toBe(pluginDbName)
      expect(db1.verno).toBe(1)
      expect(mainCloseSpy).not.toHaveBeenCalled()
      expect(mainDb.verno).toBe(1)

      await db1.table("sre-agent:incidents").put({ id: "i1", status: "open" })

      // Identical call is idempotent with zero version bump.
      const db1Again = await ensurePluginDbSchema(mainDb, "sre-agent", {
        tables: [{ name: "incidents", schema: "&id, status" }],
      })
      expect(db1Again.verno).toBe(1)

      // Adding an index bumps ONLY the plugin DB (1 -> 2), preserving rows and leaving mainDb untouched.
      const db2 = await ensurePluginDbSchema(mainDb, "sre-agent", {
        tables: [{ name: "incidents", schema: "&id, status, updatedAt" }],
      })
      expect(db2.verno).toBe(2)
      expect(await db2.table("sre-agent:incidents").get("i1")).toEqual({ id: "i1", status: "open" })
      expect(mainCloseSpy).not.toHaveBeenCalled()
      expect(mainDb.verno).toBe(1)

      // Directory in mainDb records dedicated-v1 backend.
      expect(await mainDb.table("pluginDexieMeta").get("sre-agent")).toMatchObject({
        storageBackend: "dedicated-v1",
        dbName: pluginDbName,
      })
    } finally {
      closeAllPluginDbsForMain(mainName)
      mainDb.close()
      await Dexie.delete(mainName)
      await Dexie.delete(pluginDbName)
    }
  })

  it("synchronously reconstructs a schema-declared handle after versionchange eviction (for useLiveQuery)", async () => {
    const mainName = uniqueMain("vc")
    const mainDb = new Dexie(mainName)
    mainDb.version(1).stores({ ...PLUGIN_DB_INTERNAL_STORES })
    await mainDb.open()
    const pluginDbName = pluginDatabaseName(mainName, "agentic-delivery")

    try {
      const db = await ensurePluginDbSchema(mainDb, "agentic-delivery", {
        tables: [{ name: "deliveries", schema: "&id" }],
      })
      await db.table("agentic-delivery:deliveries").put({ id: "d1", title: "Ship it" })

      // Simulate versionchange closing & evicting the active handle.
      db.on("versionchange").fire({} as IDBVersionChangeEvent)
      expect(db.isOpen()).toBe(false)

      // Synchronous lookup immediately hands back a fresh schema-declared handle.
      const recovered = getPluginDbSync(mainName, "agentic-delivery")
      expect(recovered).not.toBe(db)
      expect(await recovered.table("agentic-delivery:deliveries").get("d1")).toEqual({
        id: "d1",
        title: "Ship it",
      })
    } finally {
      closeAllPluginDbsForMain(mainName)
      mainDb.close()
      await Dexie.delete(mainName)
      await Dexie.delete(pluginDbName)
    }
  })

  it("opens an existing plugin DB without a manifest and deletes it cleanly on purge", async () => {
    const mainName = uniqueMain("offline")
    const mainDb = new Dexie(mainName)
    mainDb.version(1).stores({ ...PLUGIN_DB_INTERNAL_STORES })
    await mainDb.open()
    const pluginDbName = pluginDatabaseName(mainName, "zhihu-content-pipeline")

    try {
      const db = await ensurePluginDbSchema(
        mainDb,
        "zhihu-content-pipeline",
        { tables: [{ name: "topics", schema: "&id" }] },
        { currentVersion: 3 }
      )
      await db.table("zhihu-content-pipeline:topics").put({ id: "t1", title: "AI" })

      // Evict all in-memory handles & schemas (simulates cold start with plugin disabled).
      closeAllPluginDbsForMain(mainName)

      const reopened = await openExistingPluginDb(mainName, "zhihu-content-pipeline")
      expect(reopened).not.toBeNull()
      expect(await reopened!.table("zhihu-content-pipeline:topics").get("t1")).toEqual({
        id: "t1",
        title: "AI",
      })
      const meta = await readAuthoritativePluginMeta(mainDb, "zhihu-content-pipeline")
      expect(meta?.appliedMigrationVersion).toBe(3)

      await deleteDedicatedPluginDb(mainName, "zhihu-content-pipeline")
      expect(await Dexie.exists(pluginDbName)).toBe(false)
      expect(await openExistingPluginDb(mainName, "zhihu-content-pipeline")).toBeNull()
    } finally {
      closeAllPluginDbsForMain(mainName)
      mainDb.close()
      await Dexie.delete(mainName)
      await Dexie.delete(pluginDbName)
    }
  })

  it("does not poison cachedDbs or knownSchemas when getPluginDbSync runs before openExistingPluginDb", async () => {
    const mainName = uniqueMain("poison")
    const mainDb = new Dexie(mainName)
    mainDb.version(1).stores({ ...PLUGIN_DB_INTERNAL_STORES })
    await mainDb.open()
    const pluginDbName = pluginDatabaseName(mainName, "sre-agent")

    try {
      const db = await ensurePluginDbSchema(mainDb, "sre-agent", {
        tables: [{ name: "incidents", schema: "&id" }],
      })
      await db.table("sre-agent:incidents").put({ id: "i-1", title: "kept" })
      // Simulate fresh boot (empty in-memory caches).
      closeAllPluginDbsForMain(mainName)

      // Calling getPluginDbSync before openExistingPluginDb must NOT cache an empty v1 handle.
      const uncached = getPluginDbSync(mainName, "sre-agent")
      expect(uncached.tables.map((t) => t.name)).not.toContain("sre-agent:incidents")

      // Concurrent openExistingPluginDb calls deduplicate and recover the full schema + rows.
      const [a, b] = await Promise.all([
        openExistingPluginDb(mainName, "sre-agent"),
        openExistingPluginDb(mainName, "sre-agent"),
      ])
      expect(a).not.toBeNull()
      expect(a).toBe(b)
      expect(a!.tables.map((t) => t.name)).toContain("sre-agent:incidents")
      expect(await a!.table("sre-agent:incidents").get("i-1")).toEqual({ id: "i-1", title: "kept" })
    } finally {
      closeAllPluginDbsForMain(mainName)
      mainDb.close()
      await Dexie.delete(mainName)
      await Dexie.delete(pluginDbName)
    }
  })
})
