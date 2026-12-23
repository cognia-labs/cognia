import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createRebindableIdbFactory, SqliteIDBFactory } from "./idb-factory"
import { binaryDir, writeBinarySync } from "./binary-store"
import { ReadOnlyError } from "./errors"
import { verifySqliteIdbFile } from "./sqlite-backend"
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

  it("lists unopened databases without leaving files and asks open ones directly", async () => {
    const options = { mode: "disk", sqliteDir: path.join(root, "sqlite") } as const
    const names = ["CogniaDB", "CogniaDB-router-fusion-v1"]
    const open = (factory: SqliteIDBFactory, name: string) =>
      new Promise<void>((resolve, reject) => {
        const request = factory.open(name, 3)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
    const seed = new SqliteIDBFactory(options)
    for (const name of names) await open(seed, name)
    seed.closeAll()
    fs.writeFileSync(path.join(options.sqliteDir, "db-broken.sqlite"), "not a database")
    const files = fs.readdirSync(options.sqliteDir)

    const factory = new SqliteIDBFactory(options)
    const byName = (list: IDBDatabaseInfo[]) => list.map((info) => info.name).sort()
    try {
      expect(byName(await factory.databases())).toEqual(names)
      expect(fs.readdirSync(options.sqliteDir)).toEqual(files)

      await open(factory, "CogniaDB")
      const stat = jest.spyOn(fs, "statSync")
      expect(byName(await factory.databases())).toEqual(names)
      const probed = stat.mock.calls.map(([file]) => path.basename(String(file)))
      expect(probed.filter((name) => name.endsWith(".sqlite-wal"))).toHaveLength(2)
      expect(probed).not.toContain("store.sqlite-wal")
    } finally {
      jest.restoreAllMocks()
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

  describe("binaries and ownership", () => {
    const openFiles = (factory: IDBFactory, name = "CogniaDB") =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(name, 1)
        request.onupgradeneeded = () => request.result.createObjectStore("files", { keyPath: "id" })
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    const run = <T>(
      db: IDBDatabase,
      mode: IDBTransactionMode,
      act: (store: IDBObjectStore) => IDBRequest<T>
    ) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction("files", mode)
        const request = act(tx.objectStore("files"))
        tx.oncomplete = () => resolve(request.result)
        tx.onabort = () => reject(tx.error)
      })
    type FileRow = { id: string; blob: Blob }

    it.each([
      ["the same database", "CogniaDB", (blob: Blob) => blob],
      ["a sibling database", "CogniaDB-router-fusion-v1", (blob: Blob) => blob],
      ["a copy of it", "CogniaDB", (blob: Blob) => new File([blob], "copy.bin")],
    ])("stores a held Blob again after its file was collected: %s", async (_, target, reuse) => {
      const options = {
        mode: "disk",
        sqliteDir: path.join(root, "sqlite"),
        binaryRoot: root,
      } as const
      const bytes = new Uint8Array(24 * 1024).fill(0x4d)
      const factory = new SqliteIDBFactory(options)
      try {
        const db = await openFiles(factory)
        await run(db, "readwrite", (store) => store.put({ id: "a", blob: new Blob([bytes]) }))
        const held = (await run(db, "readonly", (store) => store.get("a"))) as FileRow
        await run(db, "readwrite", (store) => store.delete("a"))
        for (const name of fs.readdirSync(binaryDir(root))) {
          fs.utimesSync(path.join(binaryDir(root), name), 1, 1)
        }
        expect(factory.maintainAll().flatMap((result) => result.prunedBinaries)).toHaveLength(1)
        const destination = target === "CogniaDB" ? db : await openFiles(factory, target)
        await run(destination, "readwrite", (store) =>
          store.put({ id: "b", blob: reuse(held.blob) })
        )
        expect(verifySqliteIdbFile(factory.getEngine(target)!.filePath!, root)).toMatchObject({
          recordCount: 1,
          binaryRefCount: 1,
        })
      } finally {
        factory.closeAll()
      }

      const reopened = new SqliteIDBFactory(options)
      try {
        const db = await openFiles(reopened, target)
        const row = (await run(db, "readonly", (store) => store.get("b"))) as FileRow
        expect(new Uint8Array(await row.blob.arrayBuffer())).toEqual(bytes)
      } finally {
        reopened.closeAll()
      }
    })

    it("keeps a replica's large values in its own file and leaves the owner's directory alone", async () => {
      const owner = path.join(root, "owner")
      fs.mkdirSync(owner)
      const orphan = writeBinarySync(owner, new Uint8Array([1, 2, 3]))
      fs.utimesSync(path.join(binaryDir(owner), orphan), 1, 1)
      const bytes = new Uint8Array(24 * 1024).fill(0x4e)
      const replica = new SqliteIDBFactory({
        mode: "disk",
        sqliteDir: path.join(root, "copy", "sqlite"),
        binaryRoot: owner,
        replica: true,
      })
      try {
        const db = await openFiles(replica)
        await run(db, "readwrite", (store) => store.put({ id: "a", blob: new Blob([bytes]) }))
        const row = (await run(db, "readonly", (store) => store.get("a"))) as FileRow
        expect(new Uint8Array(await row.blob.arrayBuffer())).toEqual(bytes)
        replica.maintainAll()
        expect(fs.readdirSync(binaryDir(owner))).toEqual([orphan])
      } finally {
        replica.closeAll()
      }
    })

    it("refuses upgrades and deletes with an error event once ownership is gone", async () => {
      let owned = true
      const sqliteDir = path.join(root, "sqlite")
      const factory = new SqliteIDBFactory({
        mode: "disk",
        sqliteDir,
        binaryRoot: root,
        assertWritable: () => {
          if (!owned) throw new ReadOnlyError("not the owner")
        },
      })
      const failure = (request: IDBOpenDBRequest) =>
        new Promise<string | undefined>((resolve, reject) => {
          request.onsuccess = () => reject(new Error("request succeeded"))
          request.onerror = () => resolve(request.error?.name)
        })
      const auxiliary = "CogniaDB-router-fusion-v1"
      try {
        for (const name of ["CogniaDB", auxiliary]) (await openFiles(factory, name)).close()
        const files = fs.readdirSync(sqliteDir).filter((name) => name.endsWith(".sqlite"))
        owned = false
        for (const name of ["CogniaDB", auxiliary]) {
          expect(await failure(factory.open(name, 2))).toBe("ReadOnlyError")
          expect(await failure(factory.deleteDatabase(name))).toBe("ReadOnlyError")
        }
        expect(await failure(factory.open("CogniaDB-new", 1))).toBe("ReadOnlyError")
        expect(fs.readdirSync(sqliteDir).filter((name) => name.endsWith(".sqlite"))).toEqual(files)

        owned = true
        for (const name of ["CogniaDB", auxiliary]) {
          const db = await openFiles(factory, name)
          expect(db.version).toBe(1)
          db.close()
        }
      } finally {
        factory.closeAll()
      }
    })
  })
})
