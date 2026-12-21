/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { createOrderedStoreRequestsMiddleware } from "./ordered-store-requests"

describe("createOrderedStoreRequestsMiddleware", () => {
  it("serializes un-awaited put followed by delete and get within one transaction", async () => {
    const dbName = `ordered-req-${Math.random().toString(36).slice(2)}`
    const db = new Dexie(dbName)
    let releaseFirstWrite: (() => void) | undefined
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })

    // Simulate an async inner middleware (like WebCrypto encryption) where the
    // first put delays longer than the subsequent delete/get.
    db.use({
      stack: "dbcore",
      name: "SlowPut",
      level: 2,
      create: (down) => ({
        ...down,
        table: (name) => {
          const table = down.table(name)
          if (name !== "items") return table
          return {
            ...table,
            mutate: async (req) => {
              if (req.type === "put") {
                await Dexie.waitFor(firstWriteBlocked)
              }
              return table.mutate(req)
            },
          }
        },
      }),
    })
    db.use(createOrderedStoreRequestsMiddleware((name) => name === "items"))
    db.version(1).stores({ items: "&id" })

    try {
      const observed = await db.transaction("rw", db.table("items"), async () => {
        const t = db.table<{ id: string; v: number }, string>("items")
        const p1 = t.put({ id: "x", v: 1 })
        const p2 = t.delete("x")
        const p3 = t.get("x")
        // Unblock the slow put after delete + get were already issued.
        queueMicrotask(() => releaseFirstWrite?.())
        await Promise.all([p1, p2])
        return p3
      })
      expect(observed).toBeUndefined()
      expect(await db.table("items").get("x")).toBeUndefined()
    } finally {
      db.close()
      await Dexie.delete(dbName)
    }
  })

  it("leaves non-matching tables untouched", async () => {
    const dbName = `ordered-skip-${Math.random().toString(36).slice(2)}`
    const db = new Dexie(dbName)
    db.use(createOrderedStoreRequestsMiddleware(() => false))
    db.version(1).stores({ items: "&id" })
    try {
      await db.table("items").put({ id: "a", v: 42 })
      expect(await db.table("items").get("a")).toEqual({ id: "a", v: 42 })
    } finally {
      db.close()
      await Dexie.delete(dbName)
    }
  })
})
