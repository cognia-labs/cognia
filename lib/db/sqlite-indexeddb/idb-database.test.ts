import { SqliteIDBFactory } from "./idb-factory"

describe("sqlite-indexeddb idb-database", () => {
  it("handles versionchange, blocked events, and deleteDatabase across concurrent connections", async () => {
    const factory = new SqliteIDBFactory({ mode: "memory" })
    try {
      const db1 = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open("multi-conn", 1)
        req.onupgradeneeded = () => req.result.createObjectStore("s", { keyPath: "id" })
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

      let versionChangeReceived = false
      let blockedFired = false
      db1.onversionchange = () => {
        versionChangeReceived = true
        // Close after a brief delay so `blocked` fires first
        setTimeout(() => db1.close(), 10)
      }

      const db2 = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open("multi-conn", 2)
        req.onblocked = () => {
          blockedFired = true
        }
        req.onupgradeneeded = () => {
          req.result.createObjectStore("s2", { keyPath: "id" })
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })

      expect(versionChangeReceived).toBe(true)
      expect(blockedFired).toBe(true)
      expect(db2.version).toBe(2)
      expect(Array.from(db2.objectStoreNames)).toEqual(["s", "s2"])
      db2.close()

      // deleteDatabase removes the DB from databases()
      await new Promise<void>((resolve, reject) => {
        const req = factory.deleteDatabase("multi-conn")
        req.onsuccess = () => resolve()
        req.onerror = () => reject(req.error)
      })
      const list = await factory.databases()
      expect(list.some((d) => d.name === "multi-conn")).toBe(false)
    } finally {
      factory.closeAll()
    }
  })
})
