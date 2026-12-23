/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { CogniaDB, CURRENT_SCHEMA, CURRENT_SCHEMA_VERSION } from "./schema"

const coreSchema = Object.fromEntries(
  Object.entries(CURRENT_SCHEMA).filter((entry): entry is [string, string] => entry[1] !== null)
)
const PLUGIN_STORES = {
  "sre-agent:incidents": "&id, status, &slug, *tags, [status+updatedAt]",
  "sre-agent:notes": "++id",
  "sre-agent:blobs": "",
  "sre-agent:events": "[runId+seq], &[runId+at]",
}

const names: string[] = []
function uniqueName(tag: string): string {
  const name = `undeclared-${tag}-${Math.random().toString(36).slice(2)}`
  names.push(name)
  return name
}

/** A database as an older build left it, with plugin stores next to the core ones. */
async function seedOlderDatabase(name: string, version: number, extra = PLUGIN_STORES) {
  const older = new Dexie(name)
  older.version(version).stores({ ...coreSchema, opticalArchives: "id", ...extra })
  await older.open()
  await older
    .table("sre-agent:incidents")
    .put({ id: "inc-1", slug: "one", status: "open", tags: ["db"], updatedAt: 1 })
  await older.table("sre-agent:notes").add({ text: "first" })
  await older.table("sre-agent:blobs").put({ secret: 1 }, "outbound")
  await older.table("sre-agent:events").put({ runId: "r", seq: 1, at: 1 })
  older.close()
}

function describeStores(db: Dexie, storeNames: readonly string[]) {
  const tx = db.backendDB().transaction([...storeNames], "readonly")
  return Object.fromEntries(
    storeNames.map((name) => {
      const store = tx.objectStore(name)
      const indexes = Array.from(store.indexNames, (index) => {
        const { keyPath, unique, multiEntry } = store.index(index)
        return { keyPath, unique, multiEntry }
      })
      return [name, { keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes }]
    })
  )
}

afterEach(async () => {
  for (const name of names.splice(0)) await Dexie.delete(name)
})

describe("upgrading a database that still holds plugin stores", () => {
  it.each([CURRENT_SCHEMA_VERSION - 1, CURRENT_SCHEMA_VERSION - 3, 241])(
    "keeps their rows and indexes from version %i, across a restart",
    async (version) => {
      const name = uniqueName("upgrade")
      await seedOlderDatabase(name, version)

      const upgraded = new CogniaDB(name)
      await upgraded.open()
      const stores = Object.keys(PLUGIN_STORES)
      const native = (store: string, key: IDBValidKey) =>
        new Promise<unknown>((resolve, reject) => {
          const tx = upgraded.backendDB().transaction(store, "readonly")
          const request = tx.objectStore(store).get(key)
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
      try {
        expect(upgraded.backendDB().version).toBe(CURRENT_SCHEMA_VERSION * 10)
        expect(await native("sre-agent:incidents", "inc-1")).toEqual({
          id: "inc-1",
          slug: "one",
          status: "open",
          tags: ["db"],
          updatedAt: 1,
        })
        expect(await native("sre-agent:blobs", "outbound")).toEqual({ secret: 1 })
        const shapes = describeStores(upgraded, stores)
        expect(shapes["sre-agent:notes"]).toMatchObject({ keyPath: "id", autoIncrement: true })
        expect(shapes["sre-agent:blobs"]).toMatchObject({ keyPath: null, autoIncrement: false })
        expect(shapes["sre-agent:events"]).toMatchObject({
          keyPath: ["runId", "seq"],
          indexes: [{ keyPath: ["runId", "at"], unique: true }],
        })
        expect(shapes["sre-agent:incidents"].indexes).toEqual(
          expect.arrayContaining([
            { keyPath: "status", unique: false, multiEntry: false },
            { keyPath: "slug", unique: true, multiEntry: false },
            { keyPath: "tags", unique: false, multiEntry: true },
            { keyPath: ["status", "updatedAt"], unique: false, multiEntry: false },
          ])
        )
        // An explicit `null` still retires a store.
        expect(upgraded.backendDB().objectStoreNames.contains("opticalArchives")).toBe(false)
      } finally {
        upgraded.close()
      }

      const reopened = new CogniaDB(name)
      await reopened.open()
      try {
        expect(Array.from(reopened.backendDB().objectStoreNames)).toEqual(
          expect.arrayContaining(stores)
        )
      } finally {
        reopened.close()
      }
    }
  )

  it("keeps them when a query, not boot, is what opens the database", async () => {
    const name = uniqueName("auto-open")
    await seedOlderDatabase(name, CURRENT_SCHEMA_VERSION - 1)
    const db = new CogniaDB(name)
    try {
      expect(await db.sessions.count()).toBe(0)
      expect(db.backendDB().objectStoreNames.contains("sre-agent:incidents")).toBe(true)
    } finally {
      db.close()
    }
  })
})
