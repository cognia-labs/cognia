import { SqliteIDBFactory } from "./idb-factory"
import { SqliteIDBKeyRange } from "./key-codec"

function reqResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

describe("sqlite-indexeddb idb-store-index", () => {
  it("supports autoIncrement, multiEntry, compound indexes, and IDB 3.0 getAll/getAllKeys/getAllRecords", async () => {
    const factory = new SqliteIDBFactory({ mode: "memory" })
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open("store-index-test", 1)
        req.onupgradeneeded = () => {
          const d = req.result
          const store = d.createObjectStore("docs", { keyPath: "id", autoIncrement: true })
          store.createIndex("tags", "tags", { multiEntry: true })
          store.createIndex("byKindDate", ["kind", "ts"])
          store.createIndex("slug", "slug", { unique: true })
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

      const tx = db.transaction("docs", "readwrite")
      const store = tx.objectStore("docs")
      const k1 = await reqResult(
        store.add({ kind: "note", ts: 100, slug: "s1", tags: ["a", "b", "a"] })
      )
      const k2 = await reqResult(store.add({ kind: "note", ts: 200, slug: "s2", tags: ["b", "c"] }))
      const k3 = await reqResult(
        store.add({ id: 10, kind: "doc", ts: 150, slug: "s3", tags: ["a"] })
      )
      const k4 = await reqResult(store.add({ kind: "doc", ts: 300, slug: "s4", tags: [] }))
      expect([k1, k2, k3, k4]).toEqual([1, 2, 10, 11])

      const r = db.transaction("docs", "readonly")
      const rs = r.objectStore("docs")
      expect(await reqResult(rs.count())).toBe(4)
      expect(await reqResult(rs.index("tags").getAllKeys("a"))).toEqual([1, 10])
      expect(await reqResult(rs.index("tags").count("b"))).toBe(2)

      // IDB 3.0 options dictionary with reverse direction + count
      const latestNotes = await reqResult(
        (
          rs.index("byKindDate") as unknown as {
            getAll(opts: {
              query?: IDBKeyRange
              count?: number
              direction?: IDBCursorDirection
            }): IDBRequest<Array<{ slug: string }>>
          }
        ).getAll({
          query: SqliteIDBKeyRange.bound(["note", 0], ["note", 999]),
          count: 1,
          direction: "prev",
        })
      )
      expect(latestNotes.map((x) => x.slug)).toEqual(["s2"])

      const records = await reqResult(
        (
          rs as unknown as {
            getAllRecords(opts: {
              direction?: IDBCursorDirection
              count?: number
            }): IDBRequest<Array<{ key: number; primaryKey: number; value: { slug: string } }>>
          }
        ).getAllRecords({ direction: "prev", count: 2 })
      )
      expect(records.map((x) => [x.key, x.primaryKey, x.value.slug])).toEqual([
        [11, 11, "s4"],
        [10, 10, "s3"],
      ])

      db.close()
    } finally {
      factory.closeAll()
    }
  })

  it("backfills createIndex on existing records and aborts versionchange on unique violation", async () => {
    const factory = new SqliteIDBFactory({ mode: "memory" })
    try {
      const db1 = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open("backfill-test", 1)
        req.onupgradeneeded = () => {
          req.result.createObjectStore("users", { keyPath: "id" })
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      const tx = db1.transaction("users", "readwrite")
      tx.objectStore("users").put({ id: "1", email: "dup@x.com" })
      tx.objectStore("users").put({ id: "2", email: "dup@x.com" })
      await new Promise<void>((res) => {
        tx.oncomplete = () => res()
      })
      db1.close()

      // Upgrade to v2 creating a unique index over duplicate data -> must abort and remain at v1!
      await expect(
        new Promise<IDBDatabase>((resolve, reject) => {
          const req = factory.open("backfill-test", 2)
          req.onupgradeneeded = () => {
            req.transaction!.objectStore("users").createIndex("email", "email", { unique: true })
          }
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
      ).rejects.toThrow()

      const dbCheck = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open("backfill-test")
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      expect(dbCheck.version).toBe(1)
      expect(dbCheck.transaction("users").objectStore("users").indexNames.contains("email")).toBe(
        false
      )
      dbCheck.close()
    } finally {
      factory.closeAll()
    }
  })
})
