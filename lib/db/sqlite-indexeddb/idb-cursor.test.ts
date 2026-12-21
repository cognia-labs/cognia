import { SqliteIDBFactory } from "./idb-factory"
import { SqliteIDBKeyRange } from "./key-codec"

function openDb(
  factory: SqliteIDBFactory,
  name: string,
  version: number,
  onUpgrade: (db: IDBDatabase) => void
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, version)
    req.onupgradeneeded = () => onUpgrade(req.result)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error("aborted"))
  })
}

describe("sqlite-indexeddb idb-cursor", () => {
  it("supports all 4 directions, continue(key), continuePrimaryKey, advance, update, and delete", async () => {
    const factory = new SqliteIDBFactory({ mode: "memory" })
    try {
      const db = await openDb(factory, "cursor-test", 1, (d) => {
        const store = d.createObjectStore("items", { keyPath: "id" })
        store.createIndex("byGroup", "group", { unique: false })
      })

      const w = db.transaction("items", "readwrite")
      const s = w.objectStore("items")
      for (const row of [
        { id: "a", group: 1, v: 10 },
        { id: "b", group: 1, v: 20 },
        { id: "c", group: 1, v: 30 },
        { id: "d", group: 2, v: 40 },
        { id: "e", group: 2, v: 50 },
        { id: "f", group: 3, v: 60 },
      ]) {
        s.put(row)
      }
      await txDone(w)

      // 1. nextunique & prevunique return lowest primary key per group
      const collect = (
        dir: IDBCursorDirection,
        range?: IDBKeyRange
      ): Promise<Array<[unknown, unknown]>> =>
        new Promise((resolve, reject) => {
          const out: Array<[unknown, unknown]> = []
          const tx = db.transaction("items", "readonly")
          const req = tx.objectStore("items").index("byGroup").openKeyCursor(range, dir)
          req.onsuccess = () => {
            const c = req.result
            if (!c) return resolve(out)
            out.push([c.key, c.primaryKey])
            c.continue()
          }
          req.onerror = () => reject(req.error)
        })

      expect(await collect("nextunique")).toEqual([
        [1, "a"],
        [2, "d"],
        [3, "f"],
      ])
      expect(await collect("prevunique")).toEqual([
        [3, "f"],
        [2, "d"],
        [1, "a"],
      ])
      expect(await collect("prev", SqliteIDBKeyRange.bound(1, 2))).toEqual([
        [2, "e"],
        [2, "d"],
        [1, "c"],
        [1, "b"],
        [1, "a"],
      ])

      // 2. continuePrimaryKey on non-unique index
      const jumped = await new Promise<Array<[unknown, unknown]>>((resolve, reject) => {
        const out: Array<[unknown, unknown]> = []
        const tx = db.transaction("items", "readonly")
        const req = tx.objectStore("items").index("byGroup").openKeyCursor(null, "next")
        let didJump = false
        req.onsuccess = () => {
          const c = req.result
          if (!c) return resolve(out)
          out.push([c.key, c.primaryKey])
          if (!didJump) {
            didJump = true
            c.continuePrimaryKey(1, "c")
          } else {
            c.continue()
          }
        }
        req.onerror = () => reject(req.error)
      })
      expect(jumped).toEqual([
        [1, "a"],
        [1, "c"],
        [2, "d"],
        [2, "e"],
        [3, "f"],
      ])

      // 3. advance(2) on object store
      const advanced = await new Promise<string[]>((resolve, reject) => {
        const out: string[] = []
        const tx = db.transaction("items", "readonly")
        const req = tx.objectStore("items").openCursor()
        req.onsuccess = () => {
          const c = req.result
          if (!c) return resolve(out)
          out.push(String(c.key))
          c.advance(2)
        }
        req.onerror = () => reject(req.error)
      })
      expect(advanced).toEqual(["a", "c", "e"])

      // 4. cursor.update() and cursor.delete() in readwrite transaction
      const rw = db.transaction("items", "readwrite")
      const curReq = rw.objectStore("items").openCursor()
      curReq.onsuccess = () => {
        const c = curReq.result
        if (!c) return
        if (c.key === "b") c.delete()
        else if (c.key === "d") c.update({ ...c.value, v: 999 })
        c.continue()
      }
      await txDone(rw)

      const verifyTx = db.transaction("items", "readonly")
      const all = await new Promise<Array<{ id: string; v: number }>>((resolve, reject) => {
        const r = verifyTx.objectStore("items").getAll()
        r.onsuccess = () => resolve(r.result as Array<{ id: string; v: number }>)
        r.onerror = () => reject(r.error)
      })
      expect(all.map((x) => [x.id, x.v])).toEqual([
        ["a", 10],
        ["c", 30],
        ["d", 999],
        ["e", 50],
        ["f", 60],
      ])

      db.close()
    } finally {
      factory.closeAll()
    }
  })
})
