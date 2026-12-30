/** @jest-environment jsdom */
/**
 * dexie-bridge tests — isolated per-(mainDb, pluginId) IndexedDB contract.
 *
 * Verifies:
 *  - applyPluginTables creates/updates ONLY the plugin's dedicated sibling DB
 *    and NEVER closes or bumps the shared main CogniaDB
 *  - Multi-plugin physical isolation, index updates, concurrent parallel applies,
 *    per-plugin Web Lock serialization, and MAX_TABLES_PER_PLUGIN enforcement
 *  - removePluginTables ("keep" vs "purge") — purge deletes the dedicated DB
 *    and clears any legacy mainDb residue without reopening mainDb
 *  - clearPluginTables — clears rows, snapshots, migration floor, derived data,
 *    and any pre-cutover legacy stores without reopening mainDb
 *  - ADR-0258 atomic snapshot capture & restore inside the plugin's own DB
 */

import "fake-indexeddb/auto"
import Dexie from "dexie"
import { CURRENT_SCHEMA } from "@/lib/db/schema"
import { listPluginDataSnapshots, pluginDataSnapshotStores } from "@/lib/db/plugin-data-snapshots"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import { purgeDerivedData } from "@/lib/external-services/derived-data-registry"
import {
  applyPluginTables,
  clearPluginTables,
  removePluginTables,
  restorePluginDataSnapshot,
} from "./bridge"
import { runPluginMigrations } from "./migration-runner"
import {
  __resetPluginDbManagerForTesting,
  closeAllPluginDbsForMain,
  getPluginDbSync,
  openExistingPluginDb,
  readAuthoritativePluginMeta,
} from "./plugin-db-manager"

jest.mock("@/lib/external-services/derived-data-registry", () => ({
  purgeDerivedData: jest.fn(async () => ({ purged: [], failed: [] })),
}))

const CORE_STORES = {
  pluginDexieMeta: "&pluginId, appliedAt",
  pluginDataSnapshots: CURRENT_SCHEMA.pluginDataSnapshots!,
  pluginDataSnapshotRows: CURRENT_SCHEMA.pluginDataSnapshotRows!,
}

function makeMainDb(): Dexie {
  const db = new Dexie(`test-bridge-${Math.random().toString(36).slice(2)}`)
  db.version(1).stores(CORE_STORES)
  return db
}

async function cleanupMainAndPlugins(mainDb: Dexie, pluginIds: string[]): Promise<void> {
  closeAllPluginDbsForMain(mainDb.name)
  mainDb.close()
  await Dexie.delete(mainDb.name)
  for (const id of pluginIds) {
    await Dexie.delete(pluginDatabaseName(mainDb.name, id))
  }
}

afterEach(() => {
  __resetPluginDbManagerForTesting()
  delete (navigator as unknown as { locks?: unknown }).locks
})

describe("applyPluginTables (isolated per-plugin DB)", () => {
  let mainDb: Dexie
  let createdPlugins: string[]

  beforeEach(async () => {
    mainDb = makeMainDb()
    await mainDb.open()
    createdPlugins = []
  })

  afterEach(async () => {
    await cleanupMainAndPlugins(mainDb, createdPlugins)
  })

  it("registers plugin tables inside an isolated sibling DB without touching or closing mainDb", async () => {
    createdPlugins.push("github-delivery")
    const mainCloseSpy = jest.spyOn(mainDb, "close")

    await applyPluginTables(mainDb, "github-delivery", {
      tables: [{ name: "repos", schema: "++id, fullName" }],
    })

    // Main DB stays completely static and open.
    expect(mainCloseSpy).not.toHaveBeenCalled()
    expect(mainDb.isOpen()).toBe(true)
    expect(mainDb.verno).toBe(1)
    expect(mainDb.tables.map((t) => t.name)).not.toContain("github-delivery:repos")

    // Dedicated plugin DB owns the namespaced store at v1.
    const pluginDb = getPluginDbSync(mainDb.name, "github-delivery")
    expect(pluginDb.name).toBe(pluginDatabaseName(mainDb.name, "github-delivery"))
    expect(pluginDb.verno).toBe(1)
    expect(pluginDb.tables.map((t) => t.name)).toContain("github-delivery:repos")

    // Main DB directory records the registration.
    expect(await mainDb.table("pluginDexieMeta").get("github-delivery")).toMatchObject({
      pluginId: "github-delivery",
      storageBackend: "dedicated-v1",
      dbName: pluginDb.name,
    })
  })

  it("retains previously registered table names for rollback and deletes entire DB on purge", async () => {
    createdPlugins.push("vendor")
    await applyPluginTables(mainDb, "vendor", { tables: [{ name: "old", schema: "&id" }] })
    await applyPluginTables(mainDb, "vendor", { tables: [{ name: "next", schema: "&id" }] })

    const meta = await readAuthoritativePluginMeta(mainDb, "vendor")
    expect(meta?.tableNames).toEqual(["vendor:old", "vendor:next"])

    await removePluginTables(mainDb, "vendor", "purge")
    expect(await Dexie.exists(pluginDatabaseName(mainDb.name, "vendor"))).toBe(false)
    expect(await mainDb.table("pluginDexieMeta").get("vendor")).toBeUndefined()
  })

  it("does not touch Host core tables when purging a provider plugin", async () => {
    createdPlugins.push("vendor")
    mainDb.close()
    mainDb.version(2).stores({ remoteDocumentConnections: "&captureId" })
    await mainDb.open()
    const row = {
      captureId: "kept",
      providerId: "plugin:vendor/docs",
      connectionRef: "ref",
      identityKey: "identity",
      capturedAt: 1,
    }
    await mainDb.table("remoteDocumentConnections").put(row)

    await applyPluginTables(mainDb, "vendor", { tables: [{ name: "cache", schema: "&id" }] })
    await removePluginTables(mainDb, "vendor", "purge")

    expect(await Dexie.exists(pluginDatabaseName(mainDb.name, "vendor"))).toBe(false)
    expect(await mainDb.table("remoteDocumentConnections").get(row.captureId)).toEqual(row)
  })

  it("baselines a fresh v3 install without running historical migrations", async () => {
    createdPlugins.push("fresh")
    const upgrade = jest.fn(async () => undefined)
    const dexie = {
      tables: [{ name: "items", schema: "id" }],
      migrations: [
        { toVersion: 2, upgrade: "upgrade" },
        { toVersion: 3, upgrade: "upgrade" },
      ],
    }
    await applyPluginTables(mainDb, "fresh", dexie, 3)
    const pluginDb = getPluginDbSync(mainDb.name, "fresh")
    expect((await readAuthoritativePluginMeta(mainDb, "fresh"))?.appliedMigrationVersion).toBe(3)
    await runPluginMigrations(pluginDb, "fresh", 3, dexie.migrations, { upgrade })
    expect(upgrade).not.toHaveBeenCalled()
  })

  it("serializes upgrades per plugin DB with a plugin-DB-scoped Web Lock", async () => {
    createdPlugins.push("github-delivery")
    const request = jest.fn(async (_name: string, callback: () => Promise<void>) => callback())
    Object.defineProperty(navigator, "locks", {
      value: { request },
      configurable: true,
    })

    await applyPluginTables(mainDb, "github-delivery", {
      tables: [{ name: "repos", schema: "++id, fullName" }],
    })

    expect(request).toHaveBeenCalledWith(
      `cognia-plugin-db:${pluginDatabaseName(mainDb.name, "github-delivery")}`,
      expect.any(Function)
    )
  })

  it("isolates two plugins declaring the same logical table name in parallel with zero mainDb bump", async () => {
    createdPlugins.push("plugin-a", "plugin-b")
    const mainCloseSpy = jest.spyOn(mainDb, "close")

    await Promise.all([
      applyPluginTables(mainDb, "plugin-a", { tables: [{ name: "items", schema: "++id" }] }),
      applyPluginTables(mainDb, "plugin-b", { tables: [{ name: "items", schema: "++id, name" }] }),
    ])

    const dbA = getPluginDbSync(mainDb.name, "plugin-a")
    const dbB = getPluginDbSync(mainDb.name, "plugin-b")
    expect(dbA.name).not.toBe(dbB.name)
    expect(dbA.tables.map((t) => t.name)).toContain("plugin-a:items")
    expect(dbB.tables.map((t) => t.name)).toContain("plugin-b:items")
    expect(mainCloseSpy).not.toHaveBeenCalled()
    expect(mainDb.verno).toBe(1)
  })

  it("is idempotent when re-applied with the same or reordered table declarations", async () => {
    createdPlugins.push("ordered")
    const tables = [
      { name: "items", schema: "id" },
      { name: "records", schema: "id, name" },
    ]
    await applyPluginTables(mainDb, "ordered", { tables })
    const pluginDb = getPluginDbSync(mainDb.name, "ordered")
    const vernoAfterFirst = pluginDb.verno

    await applyPluginTables(mainDb, "ordered", { tables: [...tables].reverse() })
    expect(getPluginDbSync(mainDb.name, "ordered").verno).toBe(vernoAfterFirst)
    expect((await readAuthoritativePluginMeta(mainDb, "ordered"))?.schemaFingerprint).toMatch(
      /^[0-9a-f]{64}$/
    )
  })

  it("applies index additions and removals on the plugin DB without losing data or closing mainDb", async () => {
    createdPlugins.push("indexed")
    await applyPluginTables(mainDb, "indexed", {
      tables: [{ name: "items", schema: "id, oldIndex" }],
    })
    await getPluginDbSync(mainDb.name, "indexed")
      .table("indexed:items")
      .put({ id: 1, oldIndex: "old", newIndex: "new" })
    const before = await readAuthoritativePluginMeta(mainDb, "indexed")

    await applyPluginTables(mainDb, "indexed", {
      tables: [{ name: "items", schema: "id, newIndex" }],
    })
    const pluginDb = getPluginDbSync(mainDb.name, "indexed")
    expect(pluginDb.table("indexed:items").schema.indexes.map((index) => index.name)).toEqual([
      "newIndex",
    ])
    expect(await pluginDb.table("indexed:items").where("newIndex").equals("new").count()).toBe(1)
    expect((await readAuthoritativePluginMeta(mainDb, "indexed"))?.schemaFingerprint).not.toBe(
      before?.schemaFingerprint
    )
    expect(mainDb.verno).toBe(1)
  })

  it("throws when more than MAX_TABLES_PER_PLUGIN tables are declared", async () => {
    const tables = Array.from({ length: 21 }, (_, i) => ({
      name: `table${i}`,
      schema: "++id",
    }))
    await expect(applyPluginTables(mainDb, "big-plugin", { tables })).rejects.toThrow(
      /exceeding the maximum/
    )
  })
})

describe("removePluginTables", () => {
  let mainDb: Dexie
  let createdPlugins: string[]

  beforeEach(async () => {
    mainDb = makeMainDb()
    await mainDb.open()
    createdPlugins = []
  })

  afterEach(async () => {
    await cleanupMainAndPlugins(mainDb, createdPlugins)
  })

  it("retains migration history and migrates kept data once on reinstall", async () => {
    createdPlugins.push("github-delivery")
    await applyPluginTables(
      mainDb,
      "github-delivery",
      { tables: [{ name: "repos", schema: "++id" }] },
      1
    )
    await getPluginDbSync(mainDb.name, "github-delivery")
      .table("github-delivery:repos")
      .put({ id: 1, shape: "v1" })
    const before = await readAuthoritativePluginMeta(mainDb, "github-delivery")

    await removePluginTables(mainDb, "github-delivery", "keep")
    const afterKeep = await readAuthoritativePluginMeta(mainDb, "github-delivery")
    expect(afterKeep).toMatchObject({
      appliedMigrationVersion: 1,
      schemaFingerprint: before?.schemaFingerprint,
    })

    const dexie = {
      tables: [{ name: "repos", schema: "++id, shape" }],
      migrations: [{ toVersion: 2, upgrade: "upgrade" }],
    }
    await applyPluginTables(mainDb, "github-delivery", dexie, 2)
    const pluginDb = getPluginDbSync(mainDb.name, "github-delivery")
    const upgrade = jest.fn(async (tx: import("dexie").Transaction) => {
      await tx.table("github-delivery:repos").update(1, { shape: "v2" })
    })
    await runPluginMigrations(pluginDb, "github-delivery", 2, dexie.migrations, { upgrade })
    await runPluginMigrations(pluginDb, "github-delivery", 2, dexie.migrations, { upgrade })
    expect(upgrade).toHaveBeenCalledTimes(1)
    expect(await pluginDb.table("github-delivery:repos").get(1)).toMatchObject({ shape: "v2" })
  })

  it("is a no-op for an unknown plugin", async () => {
    await expect(removePluginTables(mainDb, "unknown-plugin", "keep")).resolves.toBeUndefined()
  })

  it("purge deletes the dedicated plugin DB, directory row, and any pre-cutover legacy stores without reopening mainDb", async () => {
    createdPlugins.push("github-delivery")
    const mainCloseSpy = jest.spyOn(mainDb, "close")
    await applyPluginTables(mainDb, "github-delivery", {
      tables: [{ name: "repos", schema: "++id, fullName" }],
    })
    const pluginDbName = pluginDatabaseName(mainDb.name, "github-delivery")
    expect(await Dexie.exists(pluginDbName)).toBe(true)

    await removePluginTables(mainDb, "github-delivery", "purge")

    expect(await Dexie.exists(pluginDbName)).toBe(false)
    expect(await mainDb.table("pluginDexieMeta").get("github-delivery")).toBeUndefined()
    expect(mainCloseSpy).not.toHaveBeenCalled()
  })
})

describe("clearPluginTables", () => {
  let mainDb: Dexie
  let createdPlugins: string[]

  beforeEach(async () => {
    jest.mocked(purgeDerivedData).mockClear()
    mainDb = makeMainDb()
    await mainDb.open()
    createdPlugins = []
  })

  afterEach(async () => {
    await cleanupMainAndPlugins(mainDb, createdPlugins)
  })

  it("clears migrated data and resets migration floor so an older package can activate again", async () => {
    createdPlugins.push("migrated")
    const dexie = { tables: [{ name: "items", schema: "id" }] }
    await applyPluginTables(mainDb, "migrated", dexie, 2)
    const pluginDb = getPluginDbSync(mainDb.name, "migrated")
    await pluginDb.table("migrated:items").put({ id: 1, shape: "v2" })
    await expect(runPluginMigrations(pluginDb, "migrated", 1, [], {})).rejects.toMatchObject({
      name: "PluginDataVersionError",
    })

    await clearPluginTables(mainDb, "migrated")
    await runPluginMigrations(pluginDb, "migrated", 1, [], {})
    expect(await pluginDb.table("migrated:items").count()).toBe(0)
    expect((await readAuthoritativePluginMeta(mainDb, "migrated"))?.appliedMigrationVersion).toBe(1)
  })

  it("erases every row while keeping the dedicated DB, stores, and directory row intact", async () => {
    createdPlugins.push("github-delivery")
    await applyPluginTables(mainDb, "github-delivery", {
      tables: [
        { name: "repos", schema: "++id" },
        { name: "events", schema: "++id" },
      ],
    })
    const pluginDb = getPluginDbSync(mainDb.name, "github-delivery")
    await pluginDb.table("github-delivery:repos").bulkAdd([{ name: "a" }, { name: "b" }])
    await pluginDb.table("github-delivery:events").add({ kind: "push" })

    const cleared = await clearPluginTables(mainDb, "github-delivery")

    expect(cleared.sort()).toEqual(["github-delivery:events", "github-delivery:repos"])
    expect(await pluginDb.table("github-delivery:repos").count()).toBe(0)
    expect(await pluginDb.table("github-delivery:events").count()).toBe(0)
    expect(await openExistingPluginDb(mainDb.name, "github-delivery")).not.toBeNull()
    expect(await mainDb.table("pluginDexieMeta").get("github-delivery")).toBeDefined()
  })

  it("leaves other plugins' databases untouched", async () => {
    createdPlugins.push("alpha", "beta")
    await applyPluginTables(mainDb, "alpha", { tables: [{ name: "items", schema: "++id" }] })
    await applyPluginTables(mainDb, "beta", { tables: [{ name: "items", schema: "++id" }] })
    await getPluginDbSync(mainDb.name, "alpha").table("alpha:items").add({ v: 1 })
    await getPluginDbSync(mainDb.name, "beta").table("beta:items").add({ v: 2 })

    await clearPluginTables(mainDb, "alpha")

    expect(await getPluginDbSync(mainDb.name, "alpha").table("alpha:items").count()).toBe(0)
    expect(await getPluginDbSync(mainDb.name, "beta").table("beta:items").count()).toBe(1)
  })

  it("clears pre-cutover legacy stores in mainDb so deleted data cannot resurrect on later enable", async () => {
    createdPlugins.push("legacy-disabled")
    // Simulate a legacy mainDb with unmigrated rows for a disabled plugin.
    const legacyName = `legacy-resurrect-${Math.random().toString(36).slice(2)}`
    const setup = new Dexie(legacyName)
    setup.version(1).stores({ ...CORE_STORES, "legacy-disabled:rows": "++id" })
    await setup.open()
    await setup.table("legacy-disabled:rows").bulkAdd([{ v: 1 }, { v: 2 }])
    setup.close()

    const freshMain = new Dexie(legacyName)
    freshMain.version(1).stores(CORE_STORES)
    await freshMain.open()

    try {
      const cleared = await clearPluginTables(freshMain, "legacy-disabled")
      expect(cleared).toEqual(["legacy-disabled:rows"])

      // Enabling the plugin later must see 0 rows, not the deleted legacy rows.
      await applyPluginTables(freshMain, "legacy-disabled", {
        tables: [{ name: "rows", schema: "++id" }],
      })
      const pluginDb = getPluginDbSync(legacyName, "legacy-disabled")
      expect(await pluginDb.table("legacy-disabled:rows").count()).toBe(0)
    } finally {
      await cleanupMainAndPlugins(freshMain, ["legacy-disabled"])
    }
  })

  it("does not start a derived purge on a target selected while the registry loaded", async () => {
    const newTarget = makeMainDb()
    let active = mainDb
    const purge = clearPluginTables(() => active, "switch-before-derived")
    active = newTarget
    await expect(purge).rejects.toMatchObject({
      name: "DatabaseScopeChangedError",
      expectedDatabase: mainDb.name,
    })
    expect(purgeDerivedData).not.toHaveBeenCalledWith({
      kind: "plugin-data",
      pluginId: "switch-before-derived",
    })
    newTarget.close()
  })

  it.each([false, true])(
    "binds derived data and plugin rows to the target confirmed before waiting for the lock (switch %s)",
    async (change) => {
      const other = makeMainDb()
      const pluginId = "lock-switch"
      createdPlugins.push(pluginId)
      let active = mainDb
      const counts = () =>
        Promise.all(
          [mainDb, other].map((db) =>
            getPluginDbSync(db.name, pluginId).table("lock-switch:items").count()
          )
        )
      try {
        for (const db of [mainDb, other]) {
          await applyPluginTables(db, pluginId, { tables: [{ name: "items", schema: "&id" }] })
          await getPluginDbSync(db.name, pluginId).table("lock-switch:items").add({ id: db.name })
        }
        const request = jest.fn(async (_name: string, callback: () => Promise<string[]>) => {
          if (change) active = other
          return callback()
        })
        Object.defineProperty(navigator, "locks", { value: { request }, configurable: true })
        const reset = clearPluginTables(() => active, pluginId)
        if (change) {
          await expect(reset).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
          expect(purgeDerivedData).not.toHaveBeenCalled()
          expect(await counts()).toEqual([1, 1])
        } else {
          await expect(reset).resolves.toEqual(["lock-switch:items"])
          expect(purgeDerivedData).toHaveBeenCalledTimes(1)
          expect(await counts()).toEqual([0, 1])
        }
        expect(request).toHaveBeenCalledWith(
          `cognia-plugin-db:${pluginDatabaseName(mainDb.name, pluginId)}`,
          expect.any(Function)
        )
      } finally {
        await cleanupMainAndPlugins(other, [pluginId])
      }
    }
  )

  it.each(["metadata", "deleting"])(
    "keeps the registered transaction intact when the scope changes during %s",
    async (stage) => {
      const pluginId = "registered-switch"
      createdPlugins.push(pluginId)
      await applyPluginTables(mainDb, pluginId, { tables: [{ name: "items", schema: "&id" }] }, 2)
      const dedicated = getPluginDbSync(mainDb.name, pluginId)
      const rows = dedicated.table("registered-switch:items")
      await rows.add({ id: "saved" })
      const other = makeMainDb()
      let active = mainDb
      if (stage === "metadata") {
        dedicated.table("pluginDexieMeta").hook("reading", (value) => {
          active = other
          return value
        })
      } else {
        rows.hook("deleting", () => {
          active = other
        })
      }
      try {
        await expect(clearPluginTables(() => active, pluginId)).rejects.toMatchObject({
          name: "DatabaseScopeChangedError",
        })
        expect(await rows.count()).toBe(1)
        expect(await dedicated.table("pluginDexieMeta").get(pluginId)).toMatchObject({
          appliedMigrationVersion: 2,
        })
        expect(await mainDb.table("pluginDexieMeta").get(pluginId)).toMatchObject({
          appliedMigrationVersion: 2,
        })
      } finally {
        other.close()
      }
    }
  )

  it("keeps the legacy snapshot and directory when the target changes during snapshot lookup", async () => {
    const pluginId = "snapshot-switch"
    const other = makeMainDb()
    let active = mainDb
    await mainDb.table("pluginDexieMeta").add({ pluginId, appliedMigrationVersion: 2 })
    const { snapshots } = pluginDataSnapshotStores(mainDb)
    await snapshots.put({
      id: "capture",
      pluginId,
      kind: "skipped",
      reason: "insufficient-space",
      createdAt: 10,
      dataVersion: 1,
      migratedTo: 2,
    })
    snapshots.hook("reading", (value) => {
      active = other
      return value
    })
    try {
      await expect(clearPluginTables(() => active, pluginId)).rejects.toMatchObject({
        name: "DatabaseScopeChangedError",
      })
      expect(await snapshots.count()).toBe(1)
      expect(await mainDb.table("pluginDexieMeta").get(pluginId)).toMatchObject({
        appliedMigrationVersion: 2,
      })
    } finally {
      other.close()
    }
  })

  it("leaves another target alone when the active one changes during the purge", async () => {
    const targetA = makeMainDb()
    const targetB = makeMainDb()
    const manifest = { tables: [{ name: "items", schema: "&id" }] }
    try {
      for (const target of [targetA, targetB]) {
        await applyPluginTables(target, "switch-plugin", manifest)
        const pluginDb = getPluginDbSync(target.name, "switch-plugin")
        await pluginDb.table("switch-plugin:items").put({ id: target.name })
      }
      let active = targetA
      jest.mocked(purgeDerivedData).mockImplementationOnce(async () => {
        active = targetB
        return { purged: [], failed: [] }
      })

      await expect(clearPluginTables(() => active, "switch-plugin")).rejects.toMatchObject({
        name: "DatabaseScopeChangedError",
        expectedDatabase: targetA.name,
      })
      for (const target of [targetA, targetB]) {
        const pluginDb = await openExistingPluginDb(target.name, "switch-plugin")
        expect(await pluginDb!.table("switch-plugin:items").count()).toBe(1)
      }
    } finally {
      await cleanupMainAndPlugins(targetA, ["switch-plugin"])
      await cleanupMainAndPlugins(targetB, ["switch-plugin"])
    }
  })

  it("rolls back the directory update if the target changes before it commits", async () => {
    const pluginId = "metadata-switch"
    const other = makeMainDb()
    let active = mainDb
    const directory = mainDb.table("pluginDexieMeta")
    await directory.add({ pluginId, appliedMigrationVersion: 2 })
    directory.hook("updating", () => {
      active = other
    })
    try {
      await expect(clearPluginTables(() => active, pluginId)).rejects.toMatchObject({
        name: "DatabaseScopeChangedError",
      })
      expect(await directory.get(pluginId)).toMatchObject({ appliedMigrationVersion: 2 })
    } finally {
      other.close()
    }
  })

  it("returns empty list for unknown plugin after purging derived data and fails when purger fails", async () => {
    await expect(clearPluginTables(mainDb, "unknown-plugin")).resolves.toEqual([])
    expect(purgeDerivedData).toHaveBeenCalledWith({
      kind: "plugin-data",
      pluginId: "unknown-plugin",
    })

    jest.mocked(purgeDerivedData).mockResolvedValueOnce({ purged: [], failed: ["external-sync"] })
    await expect(clearPluginTables(mainDb, "sync-only")).rejects.toThrow(
      "Plugin derived data purge failed"
    )
  })
})

describe("plugin data snapshots (ADR-0258 inside isolated plugin DB)", () => {
  let mainDb: Dexie
  let pluginDb: Dexie
  const reshape = async (tx: import("dexie").Transaction) => {
    await tx
      .table("p:items")
      .toCollection()
      .modify((row: { shape: string }) => {
        row.shape = "v2"
      })
  }
  const migrateTo = (version: number) =>
    runPluginMigrations(
      pluginDb,
      "p",
      version,
      Array.from({ length: version - 1 }, (_, i) => ({ toVersion: i + 2, upgrade: "reshape" })),
      { reshape }
    )
  const snapshots = () => listPluginDataSnapshots(pluginDb, "p")
  const ledger = async () =>
    (await readAuthoritativePluginMeta(mainDb, "p"))?.appliedMigrationVersion

  beforeEach(async () => {
    mainDb = makeMainDb()
    await mainDb.open()
    await applyPluginTables(mainDb, "p", { tables: [{ name: "items", schema: "id" }] }, 1)
    pluginDb = getPluginDbSync(mainDb.name, "p")
    await pluginDb.table("p:items").bulkPut([
      { id: 1, shape: "v1" },
      { id: 2, shape: "v1" },
    ])
  })

  afterEach(async () => {
    await cleanupMainAndPlugins(mainDb, ["p"])
  })

  it("restores rows and ledger atomically in the plugin DB and drops used snapshot", async () => {
    await migrateTo(2)
    await pluginDb.table("p:items").put({ id: 3, shape: "v2" })
    const [snapshot] = await snapshots()

    await expect(restorePluginDataSnapshot(mainDb, "p", snapshot!.id)).resolves.toEqual({
      dataVersion: 1,
      rows: 2,
    })

    expect(await pluginDb.table("p:items").toArray()).toEqual([
      { id: 1, shape: "v1" },
      { id: 2, shape: "v1" },
    ])
    expect(await ledger()).toBe(1)
    expect(await snapshots()).toEqual([])
    expect(await pluginDataSnapshotStores(pluginDb).chunks.count()).toBe(0)
    expect(mainDb.verno).toBe(1)
  })

  it("lets older package run again and newer package migrate again after restore", async () => {
    await migrateTo(2)
    const [snapshot] = await snapshots()
    await restorePluginDataSnapshot(mainDb, "p", snapshot!.id)
    await expect(runPluginMigrations(pluginDb, "p", 1, [], {})).resolves.toBeUndefined()
    await migrateTo(2)
    expect(await pluginDb.table("p:items").get(1)).toEqual({ id: 1, shape: "v2" })
    expect(await snapshots()).toHaveLength(1)
  })

  it("goes back two migrations and forgets newer snapshots", async () => {
    await migrateTo(2)
    await migrateTo(3)
    const records = await snapshots()
    expect(records.map((r) => r.dataVersion)).toEqual([2, 1])

    await restorePluginDataSnapshot(mainDb, "p", records[1]!.id)

    expect(await ledger()).toBe(1)
    expect(await pluginDb.table("p:items").get(1)).toEqual({ id: 1, shape: "v1" })
    expect(await snapshots()).toEqual([])
  })

  it("empties a store registered after the snapshot while keeping it registered", async () => {
    await migrateTo(2)
    const [snapshot] = await snapshots()
    await applyPluginTables(mainDb, "p", {
      tables: [
        { name: "items", schema: "id" },
        { name: "later", schema: "++id" },
      ],
    })
    pluginDb = getPluginDbSync(mainDb.name, "p")
    await pluginDb.table("p:later").add({ v: 1 })

    await restorePluginDataSnapshot(mainDb, "p", snapshot!.id)

    expect(await pluginDb.table("p:later").count()).toBe(0)
    expect((await readAuthoritativePluginMeta(mainDb, "p"))?.tableNames.sort()).toEqual([
      "p:items",
      "p:later",
    ])
  })

  it("restores outbound keys with their rows", async () => {
    await applyPluginTables(mainDb, "p", {
      tables: [
        { name: "items", schema: "id" },
        { name: "kv", schema: "" },
      ],
    })
    pluginDb = getPluginDbSync(mainDb.name, "p")
    await pluginDb.table("p:kv").put({ value: "a" }, "key-a")
    await migrateTo(2)
    await pluginDb.table("p:kv").clear()
    const [snapshot] = await snapshots()

    await restorePluginDataSnapshot(mainDb, "p", snapshot!.id)

    expect(await pluginDb.table("p:kv").get("key-a")).toEqual({ value: "a" })
  })

  it("changes nothing when the snapshot is incomplete", async () => {
    await migrateTo(2)
    const [snapshot] = await snapshots()
    await pluginDataSnapshotStores(pluginDb).chunks.delete([snapshot!.id, "p:items", 0])

    await expect(restorePluginDataSnapshot(mainDb, "p", snapshot!.id)).rejects.toThrow(
      "missing chunk 0 of p:items"
    )

    expect(await pluginDb.table("p:items").get(1)).toEqual({ id: 1, shape: "v2" })
    expect(await ledger()).toBe(2)
    expect(await snapshots()).toHaveLength(1)
  })

  it("refuses another plugin's snapshot and skipped snapshots", async () => {
    await migrateTo(2)
    const [snapshot] = await snapshots()
    await expect(restorePluginDataSnapshot(mainDb, "other", snapshot!.id)).rejects.toThrow(
      'Plugin "other" has no data snapshot'
    )
    await pluginDataSnapshotStores(pluginDb).snapshots.put({
      kind: "skipped",
      id: "skipped-1",
      pluginId: "p",
      dataVersion: 2,
      migratedTo: 3,
      createdAt: Date.now() + 10,
      reason: "insufficient-space",
    })
    await expect(restorePluginDataSnapshot(mainDb, "p", "skipped-1")).rejects.toThrow(
      "no data snapshot skipped-1"
    )
  })

  it("clearing or purging plugin deletes its snapshots while keeping retains them", async () => {
    await migrateTo(2)
    await removePluginTables(mainDb, "p", "keep")
    expect(await snapshots()).toHaveLength(1)

    await clearPluginTables(mainDb, "p")
    expect(await snapshots()).toEqual([])
    expect(await pluginDataSnapshotStores(pluginDb).chunks.count()).toBe(0)

    await migrateTo(2)
    expect(await snapshots()).toHaveLength(1)
    await removePluginTables(mainDb, "p", "purge")
    expect(await Dexie.exists(pluginDatabaseName(mainDb.name, "p"))).toBe(false)
  })

  it("restores a pre-cutover snapshot from mainDb into dedicated PluginDexieDB without closing or bumping mainDb", async () => {
    const legacyMain = makeMainDb()
    await legacyMain.open()
    const mainCloseSpy = jest.spyOn(legacyMain, "close")
    const legacyPlugin = "legacy-snap-plugin"
    await legacyMain.table("pluginDexieMeta").put({
      pluginId: legacyPlugin,
      tableNames: [`${legacyPlugin}:items`],
      dexieVersion: 1,
      appliedMigrationVersion: 2,
      appliedAt: 100,
    })
    await legacyMain.table("pluginDataSnapshots").put({
      id: "legacy-snap-1",
      pluginId: legacyPlugin,
      kind: "captured",
      dataVersion: 1,
      migratedTo: 2,
      createdAt: 50,
      tables: [
        {
          name: `${legacyPlugin}:items`,
          schema: "&id",
          outboundKeys: false,
          rows: 1,
          chunks: 1,
        },
      ],
      rows: 1,
      bytes: 64,
    })
    await legacyMain.table("pluginDataSnapshotRows").put({
      snapshotId: "legacy-snap-1",
      table: `${legacyPlugin}:items`,
      chunk: 0,
      values: [{ id: "row-1", shape: "v1" }],
    })

    try {
      const res = await restorePluginDataSnapshot(legacyMain, legacyPlugin, "legacy-snap-1")
      expect(res).toEqual({ dataVersion: 1, rows: 1 })
      // Main DB was NEVER closed or version-bumped!
      expect(mainCloseSpy).not.toHaveBeenCalled()
      expect(legacyMain.verno).toBe(1)
      expect(await legacyMain.table("pluginDataSnapshots").count()).toBe(0)

      const dedicated = await openExistingPluginDb(legacyMain.name, legacyPlugin)
      expect(dedicated).not.toBeNull()
      expect(await dedicated!.table(`${legacyPlugin}:items`).get("row-1")).toEqual({
        id: "row-1",
        shape: "v1",
      })
      expect(
        (await readAuthoritativePluginMeta(legacyMain, legacyPlugin))?.appliedMigrationVersion
      ).toBe(1)
    } finally {
      await cleanupMainAndPlugins(legacyMain, [legacyPlugin])
    }
  })

  describe("from a database that still holds the plugin's data itself", () => {
    const plugin = "still-shared"
    const items = `${plugin}:items`
    const later = `${plugin}:later`
    let legacyMain: Dexie

    /** v1 → v2 → v3 ran before plugins had their own databases; `later` came with v3. */
    beforeEach(async () => {
      legacyMain = new Dexie(`test-bridge-legacy-${Math.random().toString(36).slice(2)}`)
      legacyMain.version(1).stores({ ...CORE_STORES, [items]: "&id", [later]: "&id" })
      await legacyMain.table(items).put({ id: "a", shape: "v3" })
      await legacyMain.table(later).put({ id: "l" })
      await legacyMain.table("pluginDexieMeta").put({
        pluginId: plugin,
        tableNames: [items, later],
        dexieVersion: 1,
        appliedMigrationVersion: 3,
        appliedAt: 1,
      })
      for (const version of [1, 2]) {
        await legacyMain.table("pluginDataSnapshots").put({
          id: `at-v${version}`,
          pluginId: plugin,
          kind: "captured",
          dataVersion: version,
          migratedTo: version + 1,
          createdAt: version * 10,
          tables: [{ name: items, schema: "&id", outboundKeys: false, rows: 2, chunks: 1 }],
          rows: 2,
          bytes: 64,
        })
        await legacyMain.table("pluginDataSnapshotRows").put({
          snapshotId: `at-v${version}`,
          table: items,
          chunk: 0,
          values: ["a", "b"].map((id) => ({ id, shape: `v${version}` })),
        })
      }
    })
    afterEach(() => cleanupMainAndPlugins(legacyMain, [plugin]))

    const shapes = async () => {
      const db = (await openExistingPluginDb(legacyMain.name, plugin))!
      return (await db.table(items).toArray()).map((row) => row.shape)
    }

    it("goes back one version and then another", async () => {
      await restorePluginDataSnapshot(legacyMain, plugin, "at-v2")
      expect(await shapes()).toEqual(["v2", "v2"])
      await restorePluginDataSnapshot(legacyMain, plugin, "at-v1")
      expect(await shapes()).toEqual(["v1", "v1"])
    })

    it("registers only the tables it created, so either version activates again", async () => {
      await restorePluginDataSnapshot(legacyMain, plugin, "at-v1")
      expect((await readAuthoritativePluginMeta(legacyMain, plugin))?.tableNames).toEqual([items])
      expect((await legacyMain.table("pluginDexieMeta").get(plugin)).tableNames).toEqual([items])

      const activate = async (version: number, tables: string[]) => {
        await applyPluginTables(
          legacyMain,
          plugin,
          { tables: tables.map((name) => ({ name, schema: "&id" })) },
          version
        )
        const db = (await openExistingPluginDb(legacyMain.name, plugin))!
        await runPluginMigrations(db, plugin, version, [], {})
      }
      await activate(1, ["items"])
      await activate(3, ["items", "later"])
      expect(await shapes()).toEqual(["v1", "v1"])
    })

    it("refuses a snapshot that lost rows and leaves the data and its copies alone", async () => {
      await legacyMain.table("pluginDataSnapshotRows").update(["at-v2", items, 0], {
        values: [{ id: "a", shape: "v2" }],
      })
      await expect(restorePluginDataSnapshot(legacyMain, plugin, "at-v2")).rejects.toThrow(
        `holds 1 of the 2 rows captured from ${items}`
      )
      expect(await legacyMain.table(items).toArray()).toEqual([{ id: "a", shape: "v3" }])
      expect(await legacyMain.table("pluginDataSnapshots").count()).toBe(2)
      expect((await readAuthoritativePluginMeta(legacyMain, plugin))?.appliedMigrationVersion).toBe(
        3
      )
    })
  })
})
