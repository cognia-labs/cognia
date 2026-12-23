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

  // Dexie follows an `await` to its transaction by counting microtasks, so a
  // second event before they have run makes it lose the first transaction.
  describe("runs the microtasks of one event before the next one", () => {
    let factory: SqliteIDBFactory
    let db: IDBDatabase
    let settling: string | null
    let overlaps: string[]

    /** Note an event that arrives while the microtasks of another are still running. */
    const deliver = (name: string) => {
      if (settling) overlaps.push(`${name} during ${settling}`)
      settling = name
      let turns = 20
      const next = () => {
        turns -= 1
        if (turns > 0) queueMicrotask(next)
        else if (settling === name) settling = null
      }
      queueMicrotask(next)
    }

    const watch = (name: string, tx: IDBTransaction) =>
      new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => {
          deliver(`${name}:complete`)
          resolve()
        }
        tx.onabort = () => reject(tx.error ?? new Error("aborted"))
      })

    beforeEach(async () => {
      settling = null
      overlaps = []
      factory = new SqliteIDBFactory({
        mode: "disk",
        sqliteDir: path.join(root, "sqlite"),
        binaryRoot: root,
      })
      db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open("CogniaDB", 1)
        request.onupgradeneeded = () => {
          for (const name of ["a", "b", "c"]) request.result.createObjectStore(name)
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    })

    afterEach(() => factory.closeAll())

    it("when several transactions start together", async () => {
      const done = ["a", "b", "c"].map((name) => {
        const tx = db.transaction(name)
        tx.objectStore(name).get("k").onsuccess = () => deliver(`${name}:success`)
        return watch(name, tx)
      })
      await Promise.all(done)
      expect(overlaps).toEqual([])
    })

    it("when a finished write lets the next one in beside a running one", async () => {
      const first = db.transaction("a", "readwrite")
      first.objectStore("a").put(1, "k").onsuccess = () => deliver("first:success")
      const beside = db.transaction("b", "readwrite")
      let reads = 12
      const read = () => {
        beside.objectStore("b").get("k").onsuccess = () => {
          deliver("beside:success")
          reads -= 1
          if (reads > 0) read()
        }
      }
      read()
      const next = db.transaction("a")
      next.objectStore("a").get("k").onsuccess = () => deliver("next:success")
      await Promise.all([watch("first", first), watch("beside", beside), watch("next", next)])
      expect(overlaps).toEqual([])
    })

    it("when a large value has been staged", async () => {
      const staged = db.transaction("a", "readwrite")
      const put = staged.objectStore("a").put(new Blob([new Uint8Array(32 * 1024)]), "k")
      const prepared = (staged as unknown as { _requests: { preStage(): Promise<unknown> }[] })
        ._requests[0]!
      const stage = prepared.preStage
      prepared.preStage = async () => {
        const value = await stage()
        // Another event is being handled when the files are ready.
        await new Promise<void>((resolve) => setImmediate(resolve))
        deliver("other:success")
        return value
      }
      put.onsuccess = () => deliver("staged:success")
      await watch("staged", staged)
      expect(overlaps).toEqual([])
    })
  })

  it("waits for a write that began while its large value was being staged", async () => {
    const factory = new SqliteIDBFactory({
      mode: "disk",
      sqliteDir: path.join(root, "sqlite"),
      binaryRoot: root,
    })
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open("CogniaDB", 1)
        request.onupgradeneeded = () => {
          for (const name of ["files", "rows"]) request.result.createObjectStore(name)
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const settled = (tx: IDBTransaction) =>
        new Promise<string>((resolve) => {
          tx.oncomplete = () => resolve("complete")
          tx.onabort = () => resolve(`abort:${tx.error?.message}`)
        })
      const files = db.transaction("files", "readwrite")
      files.objectStore("files").put(new Blob([new Uint8Array(64 * 1024)]), "k")
      const filesDone = settled(files)
      let stagedLast = false
      void filesDone.then(() => (stagedLast = true))

      // Holds the writer lock until well after the files are staged.
      const rows = db.transaction("rows", "readwrite")
      const until = Date.now() + 200
      const write = () => {
        rows.objectStore("rows").put(1, "k").onsuccess = () => {
          if (Date.now() < until) write()
        }
      }
      write()
      expect(await settled(rows)).toBe("complete")
      expect(stagedLast).toBe(false)
      expect(await filesDone).toBe("complete")
      const stored = await new Promise<Blob>((resolve, reject) => {
        const read = db.transaction("files").objectStore("files").get("k")
        read.onsuccess = () => resolve(read.result as Blob)
        read.onerror = () => reject(read.error)
      })
      expect(stored.size).toBe(64 * 1024)
    } finally {
      factory.closeAll()
    }
  })
})
