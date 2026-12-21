import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createRebindableIdbFactory, SqliteIDBFactory } from "./idb-factory"
import { binaryDir, writeBinarySync } from "./binary-store"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"

describe("sqlite-indexeddb idb-factory", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-idb-fac-"))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("persists on disk across factory restarts without deadlocking nested cross-DB readwrite transactions", async () => {
    const sqliteDir = path.join(root, "sqlite")
    const f1 = new SqliteIDBFactory({ mode: "disk", sqliteDir, binaryRoot: root })

    const open = (factory: IDBFactory, name: string, ver: number, storeName: string) =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open(name, ver)
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(storeName)) {
            req.result.createObjectStore(storeName, { keyPath: "id" })
          }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

    const dbA = await open(f1, "CogniaDB", 1, "items")
    const dbB = await open(f1, "cognia-named-locks:test:availability", 1, "locks")

    // Simulate lib/locks/named-lock.ts: hold a readwrite tx open on DB A while DB B commits a readwrite tx
    const txA = dbA.transaction("items", "readwrite")
    txA.objectStore("items").put({ id: "persisted", val: 42 })

    const dbBCommitted = new Promise<void>((resolve, reject) => {
      const txB = dbB.transaction("locks", "readwrite")
      txB.objectStore("locks").put({ id: "lock-1", owner: "me" })
      txB.oncomplete = () => resolve()
      txB.onerror = () => reject(txB.error)
    })

    // Keep txA active with a store.get(-Infinity) ping until dbB commits (no deadlock!)
    await Promise.all([
      dbBCommitted,
      new Promise<void>((resolve, reject) => {
        txA.oncomplete = () => resolve()
        txA.onerror = () => reject(txA.error)
      }),
    ])

    expect(f1.sequence("CogniaDB")).toBeGreaterThanOrEqual(2)
    f1.closeAll()

    // Reopen on disk with a brand-new factory -> data survives on disk in store.sqlite
    expect(fs.existsSync(path.join(sqliteDir, "store.sqlite"))).toBe(true)
    const f2 = new SqliteIDBFactory({ mode: "disk", sqliteDir, binaryRoot: root })
    try {
      const dbA2 = await open(f2, "CogniaDB", 1, "items")
      const row = await new Promise<{ id: string; val: number } | undefined>((resolve, reject) => {
        const r = dbA2.transaction("items").objectStore("items").get("persisted")
        r.onsuccess = () => resolve(r.result as { id: string; val: number } | undefined)
        r.onerror = () => reject(r.error)
      })
      expect(row).toEqual({ id: "persisted", val: 42 })
      dbA2.close()
    } finally {
      f2.closeAll()
    }
  })

  it("defers the shared sweep while a sibling can still read a previous WAL snapshot", async () => {
    const factory = new SqliteIDBFactory({
      mode: "disk",
      sqliteDir: path.join(root, "sqlite"),
      binaryRoot: root,
    })
    try {
      for (const name of ["CogniaDB", "CogniaDB-router-fusion-v1"]) {
        await new Promise<void>((resolve, reject) => {
          const request = factory.open(name, 1)
          request.onsuccess = () => resolve()
          request.onerror = () => reject(request.error)
        })
      }
      const ref = writeBinarySync(root, new Uint8Array([1, 2, 3]))
      fs.utimesSync(path.join(binaryDir(root), ref), 1, 1)
      const sibling = factory.getEngine("CogniaDB-router-fusion-v1")!
      const reader = sibling.beginRead()
      try {
        expect(factory.maintainAll().flatMap((result) => result.prunedBinaries)).toEqual([])
      } finally {
        sibling.endRead(reader)
      }
      expect(factory.maintainAll().flatMap((result) => result.prunedBinaries)).toEqual([ref])
    } finally {
      factory.closeAll()
    }
  })

  it("supports rebindable proxy switching from memory to disk", async () => {
    const proxy = createRebindableIdbFactory(new SqliteIDBFactory({ mode: "memory" }))
    const disk = new SqliteIDBFactory({
      mode: "disk",
      sqliteDir: path.join(root, "sqlite"),
      binaryRoot: root,
    })
    try {
      const prev = proxy.rebind(disk)
      prev.closeAll()
      expect(proxy.current()).toBe(disk)
      expect(proxy.cmp(1, 2)).toBe(-1)
      const dbs = await proxy.databases()
      expect(dbs).toEqual([])
    } finally {
      disk.closeAll()
    }
  })

  it("never lets a per-plugin or router-fusion sibling DB hijack store.sqlite even when opened first", async () => {
    const sqliteDir = path.join(root, "sqlite")
    const mainDbName = "cognia-account-acct_123456-encrypted-v1"
    const pluginDbName = pluginDatabaseName(mainDbName, "cognia-meetings")
    const fusionDbName = `${mainDbName}-router-fusion-v1`

    const openStore = (factory: IDBFactory, name: string, storeName: string) =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open(name, 1)
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(storeName)) {
            req.result.createObjectStore(storeName, { keyPath: "id" })
          }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

    const f = new SqliteIDBFactory({ mode: "disk", sqliteDir, binaryRoot: root })
    try {
      // Deliberately open plugin and fusion siblings BEFORE the main account DB.
      const pluginDb = await openStore(f, pluginDbName, "cognia-meetings:sessions")
      const fusionDb = await openStore(f, fusionDbName, "fusionRuns")
      const mainDb = await openStore(f, mainDbName, "sessions")

      const files = fs.readdirSync(sqliteDir).filter((file) => file.endsWith(".sqlite"))
      expect(files).toContain("store.sqlite")
      expect(files.filter((file) => file.startsWith("db-"))).toHaveLength(2)

      // Confirm store.sqlite is owned by mainDbName, not pluginDbName or fusionDbName.
      const { DatabaseSync } = await import("node:sqlite")
      const raw = new DatabaseSync(path.join(sqliteDir, "store.sqlite"), { readOnly: true })
      const rows = raw.prepare("SELECT name FROM idb_databases").all() as Array<{ name: string }>
      raw.close()
      expect(rows.map((r) => r.name)).toEqual([mainDbName])

      pluginDb.close()
      fusionDb.close()
      mainDb.close()
    } finally {
      f.closeAll()
    }
  })
})
