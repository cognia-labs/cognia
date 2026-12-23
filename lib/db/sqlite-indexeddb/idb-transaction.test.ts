import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { ReadOnlyError } from "./errors"
import { SqliteIDBFactory } from "./idb-factory"

describe("sqlite-indexeddb idb-transaction", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-idb-tx-"))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("commits surviving writes when a failed add calls event.preventDefault()", async () => {
    const factory = new SqliteIDBFactory({ mode: "memory" })
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open("tx-prevent", 1)
        req.onupgradeneeded = () => req.result.createObjectStore("items", { keyPath: "id" })
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

      const tx = db.transaction("items", "readwrite")
      const store = tx.objectStore("items")
      store.add({ id: "1", v: "first" })
      const dup = store.add({ id: "1", v: "duplicate" })
      let dupFailed = false
      dup.onerror = (ev) => {
        dupFailed = true
        ev.preventDefault()
      }
      store.add({ id: "2", v: "second" })

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(new Error("transaction should not abort"))
      })
      expect(dupFailed).toBe(true)

      const all = await new Promise<unknown[]>((resolve, reject) => {
        const r = db.transaction("items").objectStore("items").getAll()
        r.onsuccess = () => resolve(r.result)
        r.onerror = () => reject(r.error)
      })
      expect(all).toEqual([
        { id: "1", v: "first" },
        { id: "2", v: "second" },
      ])
      db.close()
    } finally {
      factory.closeAll()
    }
  })

  it("maintains strict FIFO ordering when put(Blob) is followed synchronously by get()", async () => {
    const factory = new SqliteIDBFactory({
      mode: "disk",
      sqliteDir: path.join(root, "sqlite"),
      binaryRoot: root,
    })
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open("CogniaDB", 1)
        req.onupgradeneeded = () => req.result.createObjectStore("files", { keyPath: "id" })
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

      const bytes = new Uint8Array(32 * 1024).fill(0x7c)
      const blob = new Blob([bytes], { type: "application/octet-stream" })
      const tx = db.transaction("files", "readwrite")
      const store = tx.objectStore("files")
      store.put({ id: "f1", blob })
      const readBackReq = store.get("f1")

      const readBack = await new Promise<{ id: string; blob: Blob }>((resolve, reject) => {
        readBackReq.onsuccess = () => resolve(readBackReq.result as { id: string; blob: Blob })
        readBackReq.onerror = () => reject(readBackReq.error)
      })
      expect(readBack.id).toBe("f1")
      expect(new Uint8Array(await readBack.blob.arrayBuffer())).toEqual(bytes)
      db.close()
    } finally {
      factory.closeAll()
    }
  })

  describe("when the process loses the right to write", () => {
    let owned: boolean
    let factory: SqliteIDBFactory
    let db: IDBDatabase

    const settled = (tx: IDBTransaction) =>
      new Promise<string>((resolve) => {
        tx.oncomplete = () => resolve("complete")
        tx.onabort = () => resolve(`abort:${tx.error?.name}`)
      })
    const ids = () =>
      new Promise<IDBValidKey[]>((resolve, reject) => {
        const request = db.transaction("items").objectStore("items").getAllKeys()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })

    beforeEach(async () => {
      owned = true
      factory = new SqliteIDBFactory({
        mode: "disk",
        sqliteDir: path.join(root, "sqlite"),
        binaryRoot: root,
        assertWritable: () => {
          if (!owned) throw new ReadOnlyError("not the owner")
        },
      })
      db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open("CogniaDB", 1)
        request.onupgradeneeded = () => request.result.createObjectStore("items", { keyPath: "id" })
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    })

    afterEach(() => factory.closeAll())

    it("fails the request and the transaction of a table reference obtained earlier", async () => {
      owned = false
      const tx = db.transaction("items", "readwrite")
      const request = tx.objectStore("items").put({ id: "late" })
      const outcome = await settled(tx)
      expect(request.error?.name).toBe("ReadOnlyError")
      expect(outcome).toBe("abort:ReadOnlyError")
      expect(await ids()).toEqual([])
    })

    it("aborts and rolls back a transaction that had already written", async () => {
      const tx = db.transaction("items", "readwrite")
      tx.objectStore("items").put({ id: "in-flight" }).onsuccess = () => {
        owned = false
      }
      expect(await settled(tx)).toBe("abort:ReadOnlyError")
      expect(await ids()).toEqual([])

      owned = true
      const retry = db.transaction("items", "readwrite")
      retry.objectStore("items").put({ id: "retry" })
      expect(await settled(retry)).toBe("complete")
      expect(await ids()).toEqual(["retry"])
    })

    it("writes no side file for a refused large value", async () => {
      owned = false
      const tx = db.transaction("items", "readwrite")
      tx.objectStore("items").put({ id: "blob", blob: new Blob([new Uint8Array(32 * 1024)]) })
      expect(await settled(tx)).toBe("abort:ReadOnlyError")
      expect(fs.existsSync(path.join(root, "binary"))).toBe(false)
    })
  })

  it("aborts instead of throwing when SQLite cannot open the write transaction", async () => {
    const sqliteDir = path.join(root, "sqlite")
    const factory = new SqliteIDBFactory({ mode: "disk", sqliteDir, binaryRoot: root })
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open("CogniaDB", 1)
        request.onupgradeneeded = () => request.result.createObjectStore("items")
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const begin = jest
        .spyOn(factory.getEngine("CogniaDB")!, "beginWrite")
        .mockImplementation(() => {
          throw new Error("database is locked")
        })
      const tx = db.transaction("items", "readwrite")
      tx.objectStore("items").put(1, "k")
      const error = await new Promise<DOMException | null>((resolve) => {
        tx.onabort = () => resolve(tx.error)
      })
      expect(error).toMatchObject({ name: "AbortError", message: "database is locked" })
      begin.mockRestore()
    } finally {
      factory.closeAll()
    }
  })
})
