import "./auto"

import Dexie from "dexie"
import { SqliteIDBDatabase, SqliteIDBKeyRange } from "./index"

describe("sqlite-indexeddb auto installer", () => {
  it("installs global indexedDB, IDB* constructors, and binds Dexie.dependencies", async () => {
    expect(globalThis.indexedDB).toBeDefined()
    expect(globalThis.IDBKeyRange).toBe(SqliteIDBKeyRange)
    expect(globalThis.IDBDatabase).toBe(SqliteIDBDatabase)
    expect(Dexie.dependencies.indexedDB).toBe(globalThis.indexedDB)

    const db = new Dexie("auto-probe-db")
    db.version(1).stores({ kv: "id" })
    await db.open()
    await db.table("kv").put({ id: "k1", v: "ok" })
    expect(await db.table("kv").get("k1")).toEqual({ id: "k1", v: "ok" })
    await db.delete()
  })
})
