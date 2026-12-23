/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import type { PluginDexieDatabase } from "@cognia/plugin-contract/types/plugin/plugin"
import { createDexieAPI } from "./dexie-api"

function makePluginDb(pluginId: string, tableName: string): Dexie {
  const db = new Dexie(`test-dexie-api-${Math.random().toString(36).slice(2)}`)
  db.version(1).stores({
    [`${pluginId}:${tableName}`]: "++id, name",
  })
  return db
}

describe("createDexieAPI", () => {
  let db: Dexie

  afterEach(async () => {
    await db?.delete()
  })

  it("table() returns the namespaced Dexie table", () => {
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    const table = api.table("repos")
    expect(table.name).toBe("github-delivery:repos")
  })

  it("rawDb() forwards non-table members to the underlying Dexie instance", () => {
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    // The proxy forwards everything except the namespace-guarded table/
    // transaction members, so identity-ish reads still reflect the real db.
    expect(api.rawDb().name).toBe(db.name)
  })

  it("P1 rawDb cannot recover core tables or internal database handles", async () => {
    db = makePluginDb("github-delivery", "repos")
    db.version(2).stores({ messages: "id" })
    const raw = createDexieAPI(db, "github-delivery").rawDb()
    expect((raw as unknown as { messages?: unknown }).messages).toBeUndefined()
    expect(raw.tables.map((table) => table.name)).toEqual(["github-delivery:repos"])
    expect((raw as unknown as { backendDB?: unknown }).backendDB).toBeUndefined()
    expect(Object.getOwnPropertyDescriptor(raw, "messages")).toBeUndefined()
    expect(raw.table("repos").db).toBe(raw)
    await raw.transaction("r", "repos", async (transaction) => {
      expect(transaction.db).toBe(raw)
      expect((transaction.db as unknown as { messages?: unknown }).messages).toBeUndefined()
    })
    expect(() => raw.transaction("r", db.table("messages"), async () => undefined)).toThrow(
      /namespace/
    )
  })

  it("hands callbacks the subject Dexie gives them as `this` (A05)", async () => {
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    const repos = api.table<{ id: number; name: string; stars?: number }, number>("repos")
    await repos.bulkPut([1, 2, 3].map((id) => ({ id, name: `r${id}` })))
    await repos
      .where("id")
      .equals(1)
      .modify(function (this: { value: unknown }) {
        this.value = { id: 1, name: "replaced" }
      } as never)
    await repos
      .where("id")
      .equals(2)
      .modify(function (this: { value?: unknown }) {
        delete this.value
      } as never)
    await repos
      .where("id")
      .equals(3)
      .modify((row) => {
        row.stars = 5
      })
    expect(await repos.toArray()).toEqual([
      { id: 1, name: "replaced" },
      { id: 3, name: "r3", stars: 5 },
    ])
    const scopes: unknown[] = []
    await api.rawDb().transaction("r", "repos", async function (this: unknown) {
      scopes.push(this)
    })
    expect((scopes[0] as { db: unknown }).db).toBe(api.rawDb())
  })

  it("rawDb() has exactly the members its type declares (A04)", () => {
    db = makePluginDb("github-delivery", "repos")
    const raw = createDexieAPI(db, "github-delivery").rawDb()
    const declared: Record<keyof PluginDexieDatabase, true> = {
      name: true,
      tables: true,
      table: true,
      transaction: true,
    }
    expect(Object.keys(raw).sort()).toEqual(Object.keys(declared).sort())
    for (const member of Object.keys(declared)) expect(raw).toHaveProperty(member)
  })

  it("rawDb().table() auto-namespaces a bare name", () => {
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    expect(api.rawDb().table("repos").name).toBe("github-delivery:repos")
  })

  it("rawDb().table() passes through a name already prefixed to this plugin", () => {
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    expect(api.rawDb().table("github-delivery:repos").name).toBe("github-delivery:repos")
  })

  it("rawDb().table() rejects a name prefixed to a different plugin (escape hatch closed)", () => {
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    expect(() => api.rawDb().table("other-plugin:secret")).toThrow(/not in its namespace/)
  })

  it("table() with another plugin prefix embedded in the name is caught by namespace check", () => {
    // If a plugin tries to craft a name like "other:repos", the namespaced
    // name becomes "github-delivery:other:repos" whose parsed pluginId would be
    // "github-delivery" so it still passes the guard — but the underlying Dexie
    // table won't exist. That's fine: Dexie throws on non-existent table.
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    // A plugin trying to sneak in another plugin's table:
    // "github-delivery" + ":" + "bad-plugin:data" → "github-delivery:bad-plugin:data"
    // fromNamespacedTableName would return { pluginId: "github-delivery", tableName: "bad-plugin:data" }
    // so the pluginId check passes, but Dexie.table() throws "Table not found".
    expect(() => api.table("bad-plugin:data")).toThrow()
  })

  it("table() with empty name throws because fromNamespacedTableName returns null", () => {
    db = makePluginDb("github-delivery", "repos")
    const api = createDexieAPI(db, "github-delivery")
    expect(() => api.table("")).toThrow(/not in its namespace/)
  })

  it("two plugins with the same logical table name get separate tables", () => {
    const dbA = new Dexie(`test-plugin-a-${Math.random().toString(36).slice(2)}`)
    dbA.version(1).stores({ "plugin-a:items": "++id", "plugin-b:items": "++id, name" })
    db = dbA

    const apiA = createDexieAPI(dbA, "plugin-a")
    const apiB = createDexieAPI(dbA, "plugin-b")

    expect(apiA.table("items").name).toBe("plugin-a:items")
    expect(apiB.table("items").name).toBe("plugin-b:items")
  })
})

// ── W6.6: table() accepts already-namespaced names via resolveTableName ──────
describe("table() namespace resolution (W6.6)", () => {
  it("passes an already-namespaced own-table name through (no double prefix)", () => {
    const tableMock = jest.fn().mockReturnValue({} as never)
    const api = createDexieAPI({ table: tableMock } as never, "p1")
    api.table("p1:repos")
    expect(tableMock).toHaveBeenCalledWith("p1:repos")
    api.table("repos")
    expect(tableMock).toHaveBeenCalledWith("p1:repos")
  })

  it("still rejects another plugin's prefix", () => {
    const api = createDexieAPI({ table: jest.fn() } as never, "p1")
    expect(() => api.table("p2:repos")).toThrow(/not in its namespace/)
  })

  it("supports a lazy () => Dexie resolver so handles stay live across versionchange swaps", () => {
    class FakeTable {
      constructor(
        readonly name: string,
        public db: unknown
      ) {}
    }
    const t1 = new FakeTable("p1:items", null)
    const db1 = { name: "db-v1", table: jest.fn(() => t1), tables: [t1] }
    t1.db = db1
    const t2 = new FakeTable("p1:items", null)
    const db2 = { name: "db-v2", table: jest.fn(() => t2), tables: [t2] }
    t2.db = db2

    let active = db1
    const api = createDexieAPI(() => active as never, "p1")
    expect(api.rawDb().name).toBe("db-v1")
    expect(api.table("items").db).toBe(api.rawDb())

    active = db2
    expect(api.rawDb().name).toBe("db-v2")
    expect(api.table("items").db).toBe(api.rawDb())
    expect(db2.table).toHaveBeenCalledWith("p1:items")
  })
})
