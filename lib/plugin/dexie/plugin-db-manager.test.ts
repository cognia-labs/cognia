/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie, { type Transaction } from "dexie"
import type { PluginManifestDexieBlock } from "@cognia/plugin-contract/types/plugin/index"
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
  settlePluginDbSchema,
  type PluginLocalMetaRow,
} from "./plugin-db-manager"
import { runPluginMigrations } from "./migration-runner"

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
      await db2
        .table("sre-agent:incidents")
        .add({ id: "i2", sessionId: "s", status: "open", updatedAt: 2 })
      const db3 = await ensurePluginDbSchema(mainDb, "sre-agent", {
        tables: [
          {
            name: "incidents",
            schema:
              "&id, status, updatedAt, sessionId, [sessionId+status+updatedAt+id], [status+updatedAt+id]",
          },
        ],
      })
      expect(await db3.table("sre-agent:incidents").count()).toBe(2)
      expect(
        await db3
          .table("sre-agent:incidents")
          .where("[sessionId+status+updatedAt+id]")
          .equals(["s", "open", 2, "i2"])
          .primaryKeys()
      ).toEqual(["i2"])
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

describe("upgrading a plugin's schema and data together", () => {
  const pluginId = "upgrade-plugin"
  const items = `${pluginId}:items`
  let mainDb: Dexie

  /** What `loadPluginInner` does with a version's manifest before it activates it. */
  async function activate(
    version: number,
    block: PluginManifestDexieBlock,
    handlers: Record<string, (tx: Transaction) => Promise<void>> = {}
  ): Promise<Dexie> {
    const db = await ensurePluginDbSchema(mainDb, pluginId, block, { currentVersion: version })
    await runPluginMigrations(db, pluginId, version, block.migrations ?? [], handlers)
    await settlePluginDbSchema(mainDb, pluginId, block, { currentVersion: version })
    return (await openExistingPluginDb(mainDb.name, pluginId))!
  }
  const ledgerOf = async (db: Dexie) =>
    (await db.table<PluginLocalMetaRow, string>("pluginDexieMeta").get(pluginId))!

  beforeEach(async () => {
    mainDb = new Dexie(`upgrade-main-${crypto.randomUUID()}`)
    mainDb.version(1).stores(PLUGIN_DB_INTERNAL_STORES)
    await mainDb.open()
  })
  afterEach(async () => {
    __resetPluginDbManagerForTesting()
    await Dexie.delete(pluginDatabaseName(mainDb.name, pluginId))
    await mainDb.delete()
  })

  const plain = { tables: [{ name: "items", schema: "&id, status" }] }
  const unique = {
    tables: [{ name: "items", schema: "&id, &status" }],
    migrations: [{ toVersion: 2, upgrade: "dedupe" }],
  }

  it("runs a migration once when another window commits it during the schema sync", async () => {
    const grown = { ...plain, migrations: [{ toVersion: 2, upgrade: "increment" }] }
    const increment = jest.fn(async (tx: Transaction) => {
      await tx
        .table(items)
        .toCollection()
        .modify((row: { shape: number }) => {
          row.shape += 1
        })
    })
    const db = await activate(1, plain)
    await db.table(items).put({ id: "a", shape: 1 })
    const otherWindow = new Dexie(db.name)
    await otherWindow.open()

    // The other window migrates as soon as this one writes its ledger back,
    // unless the write is part of a transaction that shuts it out until then.
    const table = db.table("pluginDexieMeta")
    const put = table.put.bind(table)
    let other: Promise<void> | undefined
    table.put = ((...args: Parameters<typeof put>) =>
      Dexie.Promise.resolve(
        (async () => {
          const outside = !Dexie.currentTransaction
          other ??= Dexie.ignoreTransaction(() =>
            runPluginMigrations(otherWindow, pluginId, 2, grown.migrations, { increment })
          )
          if (outside) await other
        })()
      ).then(() => put(...args))) as typeof table.put
    try {
      await activate(2, grown, { increment })
      await other
    } finally {
      table.put = put
      otherWindow.close()
    }

    const after = (await openExistingPluginDb(mainDb.name, pluginId))!
    expect(increment).toHaveBeenCalledTimes(1)
    expect(await after.table(items).get("a")).toEqual({ id: "a", shape: 2 })
    expect(await after.table("pluginDataSnapshots").count()).toBe(1)
    expect((await ledgerOf(after)).appliedMigrationVersion).toBe(2)
  })

  it("lets the migration clean the rows before a new unique index is enforced", async () => {
    const db = await activate(1, plain)
    await db.table(items).bulkPut([
      { id: "a", status: "open" },
      { id: "b", status: "open" },
    ])
    const upgraded = await activate(2, unique, {
      dedupe: async (tx) => {
        const seen = await tx.table(items).where("status").equals("open").toArray()
        await tx.table(items).update(seen[1].id, { status: "closed" })
      },
    })
    expect(await upgraded.table(items).count()).toBe(2)
    await expect(upgraded.table(items).add({ id: "c", status: "open" })).rejects.toMatchObject({
      name: "ConstraintError",
    })
    expect((await ledgerOf(upgraded)).schemaFingerprint).toBeDefined()
  })

  it("keeps rows, snapshot and a working database when the migration leaves duplicates", async () => {
    const db = await activate(1, plain)
    await db.table(items).bulkPut([
      { id: "a", status: "open" },
      { id: "b", status: "open" },
    ])
    await expect(activate(2, unique, { dedupe: async () => undefined })).rejects.toThrow(
      "declares unique indexes its data does not satisfy"
    )
    // Same process, no restart: the failed handle must not stay cached.
    const usable = (await openExistingPluginDb(mainDb.name, pluginId))!
    expect(await usable.table(items).count()).toBe(2)
    expect(await usable.table("pluginDataSnapshots").toArray()).toEqual([
      expect.objectContaining({ kind: "captured", dataVersion: 1, rows: 2 }),
    ])
  })

  it("reopens the working schema after an upgrade the rows refuse", async () => {
    const db = await activate(1, plain)
    await db.table(items).bulkPut([
      { id: "a", status: "open" },
      { id: "b", status: "open" },
    ])
    // Same data version, so no migration is due and the index is enforced at once.
    await expect(
      ensurePluginDbSchema(mainDb, pluginId, { tables: unique.tables }, { currentVersion: 1 })
    ).rejects.toThrow()
    const again = await ensurePluginDbSchema(mainDb, pluginId, plain, { currentVersion: 1 })
    expect(await again.table(items).count()).toBe(2)
  })

  it("drops a renamed table only once no rollback can reach it", async () => {
    const both = [plain.tables[0], { name: "old", schema: "&id" }]
    const old = `${pluginId}:old`
    let db = await activate(1, { tables: both })
    await db.table(old).put({ id: "kept" })
    const stores = (handle: Dexie) => Array.from(handle.backendDB().objectStoreNames)

    db = await activate(2, plain)
    expect((await ledgerOf(db)).retiredTables).toEqual({ [old]: 2 })
    expect(stores(db)).toContain(old)
    db = await activate(3, plain)
    expect(stores(db)).toContain(old)
    db = await activate(4, plain)
    expect(stores(db)).toContain(old)

    db = await activate(5, plain)
    expect(stores(db)).not.toContain(old)
    expect(await ledgerOf(db)).toMatchObject({ tableNames: [items], retiredTables: {} })
    expect((await mainDb.table("pluginDexieMeta").get(pluginId)).tableNames).toEqual([items])
  })
})
