/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { CogniaDB, CURRENT_SCHEMA_VERSION } from "./schema"
import { ensureSessionListReady } from "./session-list"
import { assertStorageLayoutSupported, writeStorageLayoutMarker } from "./storage-layout"
import { assertCoreSchemaReady, ensureActiveDatabaseReady } from "./boot"

describe("database boot coordination", () => {
  afterEach(() => {
    delete (navigator as unknown as { locks?: unknown }).locks
  })

  it("holds a database-scoped Web Lock and opens CogniaDB exactly once on a healthy boot", async () => {
    const order: string[] = []
    const request = jest.fn(async (_name: string, callback: () => Promise<unknown>) => {
      order.push("lock")
      const result = await callback()
      order.push("unlock")
      return result
    })
    Object.defineProperty(navigator, "locks", { value: { request }, configurable: true })

    const database = {
      name: "cognia-account-locked",
      verno: CURRENT_SCHEMA_VERSION,
      tables: [{ name: "settings" }, { name: "plugins" }],
      backendDB: () => ({
        version: CURRENT_SCHEMA_VERSION * 10,
        objectStoreNames: ["settings", "plugins"],
      }),
      open: jest.fn(async () => order.push("open")),
      close: jest.fn(),
    }
    const recreateDatabase = jest.fn(() => database)

    const result = await ensureActiveDatabaseReady({
      getDatabase: () => database,
      recreateDatabase,
      verifyCoreSchema: jest.fn(() => order.push("verify")),
      assertLayoutSupported: jest.fn(async () => order.push("assert")),
      markLayout: jest.fn(async () => order.push("mark")),
      prepareSessionList: jest.fn(async () => order.push("projection")),
      seed: jest.fn(async () => order.push("seed")),
    } as never)

    expect(result).toEqual({
      databaseName: "cognia-account-locked",
      repairedCoreSchema: false,
    })
    expect(request).toHaveBeenCalledWith(
      "cognia-database-boot:cognia-account-locked",
      expect.any(Function)
    )
    // CRITICAL INVARIANT (G1): healthy boot opens CogniaDB ONCE — zero close, zero recreate!
    expect(database.open).toHaveBeenCalledTimes(1)
    expect(database.close).not.toHaveBeenCalled()
    expect(recreateDatabase).not.toHaveBeenCalled()
    expect(order).toEqual([
      "lock",
      "assert",
      "open",
      "mark",
      "verify",
      "projection",
      "seed",
      "unlock",
    ])
  })

  it("refuses an unsupported storage layout before the database is opened", async () => {
    const order: string[] = []
    const database = {
      name: "cognia-account-refused",
      tables: [],
      open: jest.fn(async () => order.push("open")),
    }
    const refusal = new Error("Local database was not written by this build (missing-marker).")

    await expect(
      ensureActiveDatabaseReady({
        getDatabase: () => database,
        recreateDatabase: jest.fn(() => database),
        verifyCoreSchema: jest.fn(() => undefined),
        assertLayoutSupported: jest.fn(async () => {
          order.push("assert")
          throw refusal
        }),
        markLayout: jest.fn(async () => undefined),
        prepareSessionList: jest.fn(async () => undefined),
        seed: jest.fn(async () => undefined),
      } as never)
    ).rejects.toThrow(refusal)

    expect(order).toEqual(["assert"])
    expect(database.open).not.toHaveBeenCalled()
  })

  it("shares one ordered open -> verify -> seed attempt across concurrent callers", async () => {
    const database = {
      name: "cognia-account-concurrent",
      verno: CURRENT_SCHEMA_VERSION,
      tables: [{ name: "settings" }],
      backendDB: () => ({
        version: CURRENT_SCHEMA_VERSION * 10,
        objectStoreNames: ["settings"],
      }),
      open: jest.fn(async () => undefined),
    }
    const seed = jest.fn(async () => undefined)
    const deps = {
      getDatabase: () => database,
      recreateDatabase: jest.fn(() => database),
      verifyCoreSchema: jest.fn(() => undefined),
      assertLayoutSupported: jest.fn(async () => undefined),
      markLayout: jest.fn(async () => undefined),
      prepareSessionList: jest.fn(async () => undefined),
      seed,
    } as never

    const [first, second] = await Promise.all([
      ensureActiveDatabaseReady(deps),
      ensureActiveDatabaseReady(deps),
    ])

    expect(first).toEqual({ databaseName: "cognia-account-concurrent", repairedCoreSchema: false })
    expect(second).toEqual(first)
    expect(database.open).toHaveBeenCalledTimes(1)
    expect(seed).toHaveBeenCalledTimes(1)
  })

  it("evicts a rejected boot promise so a subsequent unlock attempt can retry", async () => {
    let failOnce = true
    const database = {
      name: "cognia-account-retry",
      verno: CURRENT_SCHEMA_VERSION,
      tables: [{ name: "settings" }],
      backendDB: () => ({
        version: CURRENT_SCHEMA_VERSION * 10,
        objectStoreNames: ["settings"],
      }),
      open: jest.fn(async () => {
        if (failOnce) {
          failOnce = false
          throw new Error("open failed")
        }
      }),
    }
    const deps = {
      getDatabase: () => database,
      recreateDatabase: jest.fn(() => database),
      verifyCoreSchema: jest.fn(() => undefined),
      assertLayoutSupported: jest.fn(async () => undefined),
      markLayout: jest.fn(async () => undefined),
      prepareSessionList: jest.fn(async () => undefined),
      seed: jest.fn(async () => undefined),
    } as never

    await expect(ensureActiveDatabaseReady(deps)).rejects.toThrow("open failed")
    await expect(ensureActiveDatabaseReady(deps)).resolves.toMatchObject({
      databaseName: "cognia-account-retry",
      repairedCoreSchema: false,
    })
  })

  it("self-heals an elevated legacy CogniaDB missing core stores while preserving legacy plugin stores", async () => {
    const name = `boot-legacy-elevated-${Math.random().toString(36).slice(2)}`
    const elevatedVersion = CURRENT_SCHEMA_VERSION + 3
    const legacy = new Dexie(name)
    legacy.version(elevatedVersion).stores({
      storageLayout: "id",
      sessions: "id",
      opticalArchives: "id", // retired core store
      "sre-agent:incidents": "&id", // legacy plugin store that must be preserved for lazy cutover
    })
    await legacy.open()
    await legacy.table("storageLayout").put({
      id: "singleton",
      layout: "single-database",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      writtenAt: 1,
    })
    await legacy.table("sessions").put({ id: "s1", title: "Keep", updatedAt: 5 })
    await legacy.table("sre-agent:incidents").put({ id: "inc-1", title: "Preserved" })
    legacy.close()

    let active = new CogniaDB(name)
    const recreateDatabase = jest.fn(() => {
      active = new CogniaDB(name)
      return active
    })
    const seed = jest.fn(async () => undefined)

    try {
      const result = await ensureActiveDatabaseReady({
        getDatabase: () => active,
        recreateDatabase,
        verifyCoreSchema: assertCoreSchemaReady,
        assertLayoutSupported: assertStorageLayoutSupported,
        markLayout: writeStorageLayoutMarker,
        prepareSessionList: ensureSessionListReady,
        seed,
      })

      expect(result).toEqual({ databaseName: name, repairedCoreSchema: true })
      expect(recreateDatabase).toHaveBeenCalledTimes(1)
      expect(seed).toHaveBeenCalledTimes(1)

      const stores = new Set(Array.from(active.backendDB().objectStoreNames))
      expect(stores.has("sessionList")).toBe(true)
      expect(stores.has("opticalArchives")).toBe(false)
      // Legacy plugin store survived untouched for later zero-reopen lazy cutover.
      expect(stores.has("sre-agent:incidents")).toBe(true)
      expect(await active.sessions.get("s1")).toMatchObject({ title: "Keep" })
    } finally {
      active.close()
      await Dexie.delete(name)
    }
  })

  it("opens a brand-new real CogniaDB exactly once without recreating", async () => {
    const name = `boot-fresh-real-${Math.random().toString(36).slice(2)}`
    const active = new CogniaDB(name)
    const openSpy = jest.spyOn(active, "open")
    const closeSpy = jest.spyOn(active, "close")
    const recreateDatabase = jest.fn(() => active)

    try {
      const result = await ensureActiveDatabaseReady({
        getDatabase: () => active,
        recreateDatabase,
        verifyCoreSchema: assertCoreSchemaReady,
        assertLayoutSupported: assertStorageLayoutSupported,
        markLayout: writeStorageLayoutMarker,
        prepareSessionList: ensureSessionListReady,
        seed: jest.fn(async () => undefined),
      })

      expect(result).toEqual({ databaseName: name, repairedCoreSchema: false })
      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(closeSpy).not.toHaveBeenCalled()
      expect(recreateDatabase).not.toHaveBeenCalled()
      expect(active.verno).toBe(CURRENT_SCHEMA_VERSION)
    } finally {
      active.close()
      await Dexie.delete(name)
    }
  })
})

describe("assertCoreSchemaReady", () => {
  it("rejects explicitly retired stores that survived on disk", () => {
    const database = {
      name: "cognia-retired",
      verno: CURRENT_SCHEMA_VERSION,
      tables: [{ name: "sessions" }],
      backendDB: () => ({
        version: CURRENT_SCHEMA_VERSION * 10,
        objectStoreNames: ["sessions", "opticalArchives"],
      }),
    }
    expect(() => assertCoreSchemaReady(database as never, ["sessions"])).toThrow("opticalArchives")
  })

  it("rejects missing required core stores", () => {
    const database = {
      name: "cognia-missing",
      verno: CURRENT_SCHEMA_VERSION,
      tables: [{ name: "sessions" }, { name: "sessionList" }],
      backendDB: () => ({
        version: CURRENT_SCHEMA_VERSION * 10,
        objectStoreNames: ["sessions"],
      }),
    }
    expect(() => assertCoreSchemaReady(database as never, ["sessions", "sessionList"])).toThrow(
      "sessionList"
    )
  })
})
