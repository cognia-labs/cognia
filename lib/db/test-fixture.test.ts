import Dexie from "dexie"
import { getDb, whenSeeded } from "./schema"
import {
  countRowsRead,
  createDbTestFixture,
  createRecreatedDbTestFixture,
  DB_TEST_TIMEOUT_MS,
} from "./test-fixture"

/** The first value a liveQuery emits, with the subscription closed behind it. */
function firstEmission<T>(query: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    // `Dexie.liveQuery`, not a named import: see `lib/db/sessions.test.ts`.
    const subscription = Dexie.liveQuery(query).subscribe({
      next: (value) => {
        subscription.unsubscribe()
        resolve(value)
      },
      error: reject,
    })
  })
}

describe("createDbTestFixture", () => {
  it("exposes the finite full-schema hook budget", () => {
    expect(DB_TEST_TIMEOUT_MS).toBe(30_000)
  })

  it("keeps getDb unavailable in an ordinary Node test runtime", () => {
    expect(() => getDb()).toThrow("getDb() called on the server — wrap usage in a client component")
  })

  it("opens the seeded database only while the fixture is active", async () => {
    const fixture = createDbTestFixture()

    await fixture.initialize()

    expect(await getDb().skills.count()).toBeGreaterThan(0)

    await fixture.dispose()
    expect(() => getDb()).toThrow("getDb() called on the server — wrap usage in a client component")
  })

  it("restores every table to the captured seeded baseline", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const seededSkillCount = await getDb().skills.count()

    await getDb().skills.clear()
    await getDb().table("settings").put({ id: "leaked-setting" })
    await fixture.restore()

    expect(await getDb().skills.count()).toBe(seededSkillCount)
    expect(await getDb().table("settings").get("leaked-setting")).toBeUndefined()
    await fixture.dispose()
  })

  it("counts the rows a read takes out of storage, filtered ones included", async () => {
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const { sessionState } = getDb()
    await sessionState.bulkAdd(
      [0, 1, 2, 3].map((n) => ({ sessionId: `s${n}`, lastReadAt: n, unreadCount: n }))
    )
    expect(await countRowsRead(sessionState, () => sessionState.toArray())).toBe(4)
    expect(
      await countRowsRead(sessionState, () =>
        sessionState.filter((row) => row.unreadCount === 3).toArray()
      )
    ).toBe(4)
    expect(
      await countRowsRead(sessionState, () => sessionState.where("unreadCount").equals(3).toArray())
    ).toBe(1)
    expect(await countRowsRead(sessionState, () => sessionState.get("s1"))).toBe(1)
    expect(await countRowsRead(sessionState, () => sessionState.get("missing"))).toBe(0)
    expect(await countRowsRead(sessionState, () => sessionState.count())).toBe(0)
    // Later reads are no longer counted.
    expect((await sessionState.toArray()).length).toBe(4)
    await fixture.dispose()
  })

  it("skips empty stores but still clears writes made outside Dexie", async () => {
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const db = getDb()
    const clear = jest.spyOn(IDBObjectStore.prototype, "clear")
    try {
      await fixture.restore()
      expect(clear).not.toHaveBeenCalled()

      await db.transaction("rw", db.settings, (tx) => {
        tx.idbtrans.objectStore("settings").put({ id: "raw-write" })
      })
      expect(await db.settings.count()).toBe(1)
      await fixture.restore()
      expect(clear).toHaveBeenCalledTimes(1)
      expect(await db.settings.count()).toBe(0)
    } finally {
      clear.mockRestore()
      await fixture.dispose()
    }
  })

  it("checks only writable stores, including writes from another connection", async () => {
    const original = IDBTransaction.prototype.objectStore
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const db = getDb()
    const count = jest.spyOn(IDBObjectStore.prototype, "count")
    try {
      const skills = await db.skills.toArray()
      const second = new Dexie(db.name)
      try {
        await second.open()
        await second.table("settings").put({ id: "another-writer" })
      } finally {
        second.close()
      }
      count.mockClear()
      await fixture.restore()
      expect(count.mock.contexts.map((store) => store.name)).toEqual(["settings"])
      expect(await db.table("settings").get("another-writer")).toBeUndefined()
      expect(await db.skills.toArray()).toEqual(skills)
      await db.skills.clear()
      await fixture.restore()
      expect(await db.skills.toArray()).toEqual(skills)
    } finally {
      count.mockRestore()
      await fixture.dispose()
    }
    expect(IDBTransaction.prototype.objectStore).toBe(original)
  })

  it("falls back to all stores after the connection is closed", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const db = getDb()
    const count = jest.spyOn(IDBObjectStore.prototype, "count")
    try {
      await db.table("settings").put({ id: "closed-write" })
      db.close()
      await fixture.restore()
      expect(count).toHaveBeenCalledTimes(db.tables.length)
      expect(await db.table("settings").get("closed-write")).toBeUndefined()
    } finally {
      count.mockRestore()
      await fixture.dispose()
    }
  })

  it("restores while application timers are fake and IndexedDB scheduling stays real", async () => {
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      await getDb().table("settings").put({ id: "timer-write" })
      await fixture.restore()
      expect(await getDb().settings.count()).toBe(0)
    } finally {
      jest.useRealTimers()
      await fixture.dispose()
    }
  })

  it("waits for callbacks that first access another store during restore", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    try {
      const tx = getDb().backendDB().transaction(["skills", "settings"], "readwrite")
      const read = tx.objectStore("skills").getKey("fixture-probe")
      const committed = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      read.onsuccess = () => tx.objectStore("settings").put({ id: "late-writer" })
      await Promise.all([fixture.restore(), committed])
      expect(await getDb().table("settings").get("late-writer")).toBeUndefined()
    } finally {
      await fixture.dispose()
    }
  })

  // Dexie keeps a liveQuery's cached result for 3s after its last subscriber
  // leaves, patches later non-transactional writes into it, and a restore's
  // explicit `clear()` marks only primary-key parts — which never overlap an
  // index query that matched nothing when it ran. Unevicted, the next test's
  // liveQuery over that index replays the previous test's rows.
  it("drops the liveQuery cache so the next test's live read sees the restored rows", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    try {
      const probe = () => getDb().sessions.where("projectId").equals("fixture-probe").toArray()
      expect(await firstEmission(probe)).toEqual([])
      await getDb().sessions.put({
        id: "fixture-probe-row",
        projectId: "fixture-probe",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      // A plain read: a live one would refresh the cache entry and hide the gap.
      expect((await probe()).map((row) => row.id)).toEqual(["fixture-probe-row"])

      await fixture.restore()

      expect(await getDb().sessions.get("fixture-probe-row")).toBeUndefined()
      expect(await firstEmission(probe)).toEqual([])
    } finally {
      await fixture.dispose()
    }
  })

  it("captures requested seed tables as empty", async () => {
    const fixture = createDbTestFixture({ emptyTables: ["skills"] })
    await fixture.initialize()

    expect(await getDb().skills.count()).toBe(0)
    await getDb().skills.put({ id: "temporary-skill", name: "Temporary" } as never)
    await fixture.restore()
    expect(await getDb().skills.count()).toBe(0)

    await fixture.dispose()
  })

  it("runs registered cleanup before restoring database state", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const cleanup = jest.fn()
    fixture.registerCleanup(async () => {
      await Promise.resolve()
      cleanup()
    })

    await fixture.restore()

    expect(cleanup).toHaveBeenCalledTimes(1)
    await fixture.dispose()
  })

  it("discards the database if a native store count is aborted", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const name = getDb().name
    await getDb().table("settings").put({ id: "pending-reset" })
    const count = IDBObjectStore.prototype.count
    const probe = jest.spyOn(IDBObjectStore.prototype, "count").mockImplementationOnce(function (
      this: IDBObjectStore
    ) {
      const request = count.call(this)
      queueMicrotask(() => this.transaction.abort())
      return request
    })
    try {
      await expect(fixture.restore()).rejects.toMatchObject({ name: "AbortError" })
      await expect(fixture.restore()).rejects.toThrow("cannot recover after a failed restore")
      expect((await indexedDB.databases()).some((db) => db.name === name)).toBe(false)
    } finally {
      probe.mockRestore()
      await fixture.dispose()
    }
  })

  it("poisons the fixture and deletes the database after a restore transaction fails", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const db = getDb()
    const failure = new Error("restore transaction failed")
    const transaction = jest.spyOn(db, "transaction").mockRejectedValueOnce(failure as never)

    try {
      await expect(fixture.restore()).rejects.toBe(failure)
      await expect(fixture.restore()).rejects.toThrow(
        "Database test fixture cannot recover after a failed restore"
      )
      expect((await indexedDB.databases()).some(({ name }) => name === db.name)).toBe(false)
    } finally {
      transaction.mockRestore()
      await fixture.dispose()
    }
  })

  it("poisons the fixture when cleanup makes a restore fail", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    fixture.registerCleanup(() => {
      throw new Error("late writer did not stop")
    })

    await expect(fixture.restore()).rejects.toThrow("late writer did not stop")
    await expect(fixture.restore()).rejects.toThrow(
      "Database test fixture cannot recover after a failed restore"
    )
    await fixture.dispose()
  })

  it("runs every cleanup and deletes the database when disposal cleanup fails", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const databaseName = getDb().name
    const trailingCleanup = jest.fn()
    fixture.registerCleanup(trailingCleanup)
    fixture.registerCleanup(() => {
      throw new Error("late writer did not stop")
    })

    await expect(fixture.dispose()).rejects.toThrow("late writer did not stop")

    expect(trailingCleanup).toHaveBeenCalledTimes(1)
    expect((await indexedDB.databases()).some(({ name }) => name === databaseName)).toBe(false)
    expect(() => getDb()).toThrow("getDb() called on the server — wrap usage in a client component")
  })

  it("aggregates multiple cleanup failures after running every cleanup", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    fixture.registerCleanup(() => {
      throw new Error("first cleanup failed")
    })
    fixture.registerCleanup(() => {
      throw new Error("second cleanup failed")
    })

    const disposal = fixture.dispose()

    await expect(disposal).rejects.toMatchObject({
      message: "Database test fixture cleanup failed",
      errors: [expect.objectContaining({ message: "second cleanup failed" }), expect.any(Error)],
    })
  })

  it("aggregates cleanup and database deletion failures", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const db = getDb()
    jest.spyOn(db, "delete").mockRejectedValueOnce(new Error("database deletion failed"))
    fixture.registerCleanup(() => {
      throw new Error("cleanup failed")
    })

    const disposal = fixture.dispose()

    await expect(disposal).rejects.toMatchObject({
      message: "Database test fixture disposal failed",
      errors: [
        expect.objectContaining({ message: "cleanup failed" }),
        expect.objectContaining({ message: "database deletion failed" }),
      ],
    })
    await db.delete()
  })

  it("supports an entirely empty baseline", async () => {
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      await whenSeeded()
      expect(await getDb().skills.count()).toBe(0)
      await fixture.restore()
      await whenSeeded()
      expect(await getDb().skills.count()).toBe(0)
    } finally {
      await fixture.dispose()
    }
  })

  it("cleans up the runtime when initialization rejects an unknown table", async () => {
    const fixture = createDbTestFixture({ emptyTables: ["missing-table"] })

    await expect(fixture.initialize()).rejects.toThrow(
      "Unknown CogniaDB table in test fixture: missing-table"
    )
    expect(() => getDb()).toThrow("getDb() called on the server — wrap usage in a client component")
  })

  it("rejects invalid lifecycle ordering and duplicate initialization", async () => {
    const fixture = createDbTestFixture()

    await expect(fixture.restore()).rejects.toThrow(
      "Database test fixture must be initialized before restore"
    )
    expect(() => fixture.registerCleanup(() => undefined)).toThrow(
      "Database test fixture must be initialized before registering cleanup"
    )
    await fixture.dispose()

    await fixture.initialize()
    await expect(fixture.initialize()).rejects.toThrow(
      "Database test fixture is already initialized"
    )
    await fixture.dispose()
    await fixture.dispose()
  })

  it("allows a registered cleanup to be withdrawn", async () => {
    const fixture = createDbTestFixture()
    await fixture.initialize()
    const cleanup = jest.fn()
    const unregister = fixture.registerCleanup(cleanup)

    unregister()
    await fixture.restore()

    expect(cleanup).not.toHaveBeenCalled()
    await fixture.dispose()
  })

  describe("shared Jest hook integration", () => {
    const fixture = createDbTestFixture({ emptyTables: ["settings"] })

    beforeAll(fixture.initialize)
    beforeEach(fixture.restore)
    afterAll(fixture.dispose)

    it("allows a test body to leave indirect writes behind", async () => {
      await getDb().table("settings").put({ id: "cross-test-leak", value: true })
      expect(await getDb().table("settings").get("cross-test-leak")).toBeDefined()
    })

    describe("nested describe", () => {
      it("restores the baseline before the next nested test", async () => {
        expect(await getDb().table("settings").get("cross-test-leak")).toBeUndefined()
      })
    })
  })
})

describe("createRecreatedDbTestFixture", () => {
  it("requires initialization and deletes the default database once per restore", async () => {
    const fixture = createRecreatedDbTestFixture({ seeded: false })
    await expect(fixture.restore()).rejects.toThrow("initialized before restore")
    await fixture.initialize()
    const deletion = jest.spyOn(Dexie.prototype, "delete")
    try {
      await fixture.restore()
      expect(deletion).toHaveBeenCalledTimes(1)
    } finally {
      deletion.mockRestore()
      await fixture.dispose()
    }
  })

  it("resets generated keys and drains registered cleanup before reopening", async () => {
    const fixture = createRecreatedDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const table = getDb().tables.find((candidate) => candidate.schema.primKey.auto)
      expect(table).toBeDefined()
      const tableName = table!.name
      const firstKey = await getDb().table(tableName).add({ fixture: "first" })
      const cleanup = jest.fn()
      fixture.registerCleanup(cleanup)
      await fixture.restore()
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(await getDb().table(tableName).count()).toBe(0)
      expect(await getDb().table(tableName).add({ fixture: "next" })).toBe(firstKey)
    } finally {
      await fixture.dispose()
    }
  })

  it("clears in-memory memory-operation caches on restore (N5)", async () => {
    const { isMemoryOperationInFlight, markMemoryOperationInFlight } =
      await import("./memory-operations")
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const release = markMemoryOperationInFlight("companion:dev:op1", "h1")
      expect(isMemoryOperationInFlight("companion:dev:op1")).toBe(true)
      await fixture.restore()
      expect(isMemoryOperationInFlight("companion:dev:op1")).toBe(false)
      release()
    } finally {
      await fixture.dispose()
    }
  })

  it("runs every registered per-database cache reset on restore", async () => {
    const { registerDatabaseCacheReset } = await import("./database-cache-reset")
    const fixture = createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const reset = jest.fn()
    const unregister = registerDatabaseCacheReset(reset)
    try {
      await fixture.restore()
      expect(reset).toHaveBeenCalledWith(getDb())
    } finally {
      unregister()
      await fixture.dispose()
    }
  })
})
