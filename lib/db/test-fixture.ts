import "fake-indexeddb/auto"

import Dexie from "dexie"
import { IDBDatabase as FakeDatabase, IDBTransaction as FakeTransaction } from "fake-indexeddb"
import {
  __enableDbRuntimeForTesting,
  __markEmptyDbSeededForTesting,
  __resetDbForTesting,
  getDb,
  whenSeeded,
  type CogniaDB,
} from "./schema"

export const DB_TEST_TIMEOUT_MS = 30_000

// Jest 30 can retain its five-second runtime default for hooks in a later
// worker even when a multi-project config reports a larger testTimeout. Every
// suite importing this fixture performs a full-schema open at least once, so
// bind the finite budget at the test-runtime boundary as well.
jest.setTimeout(DB_TEST_TIMEOUT_MS)

interface TableSnapshot {
  name: string
  values: unknown[]
}

export interface DbTestFixtureOptions {
  /** Preserve the built-in seed rows between tests. Defaults to true. */
  seeded?: boolean
  /** Tables that should be empty in the restored baseline. */
  emptyTables?: readonly string[]
}

export interface DbTestFixture {
  initialize(): Promise<void>
  restore(): Promise<void>
  dispose(): Promise<void>
  registerCleanup(cleanup: () => void | Promise<void>): () => void
}

async function clearTables(db: CogniaDB, tableNames: readonly string[]): Promise<void> {
  const tables = tableNames.map((name) => {
    const table = db.tables.find((candidate) => candidate.name === name)
    if (!table) throw new Error(`Unknown CogniaDB table in test fixture: ${name}`)
    return table
  })

  if (tables.length === 0) return
  await db.transaction("rw", tables, async () => {
    for (const table of tables) await table.clear()
  })
}

async function captureDatabase(db: CogniaDB): Promise<TableSnapshot[]> {
  return db.transaction("r", db.tables, () =>
    Promise.all(
      db.tables.map(async (table) => ({
        name: table.name,
        values: (await table.toArray()) as unknown[],
      }))
    )
  )
}

/**
 * Drop Dexie's liveQuery result cache for one database.
 *
 * The cache (`Dexie.cache`, keyed `idb://<db>/<table>`) is module-global and
 * outlives a restore: an entry stays reusable for 3s after its last subscriber
 * leaves, writes outside an explicit transaction are patched into its result,
 * and an explicit transaction evicts only entries whose observed parts overlap
 * what it mutated. A restore's `clear()` marks just the primary-key parts, and
 * an index query that matched nothing when it ran observed no primary keys, so
 * nothing evicts it: the next test's liveQuery over the same index would read
 * the previous test's rows. A restored database starts with no cached reads.
 *
 * Deleting the database needs none of this: Dexie drops every cached read of a
 * database when it creates that database anew.
 */
function evictLiveQueryCache(dbName: string): void {
  const prefix = `idb://${dbName}/`
  for (const part of Object.keys(Dexie.cache)) {
    if (part.startsWith(prefix)) delete Dexie.cache[part]
  }
}

// A transaction can write through Dexie, a cursor, or a second connection.
// Dexie binds database.transaction when opening a connection. Observe store
// access on the native test transaction instead, including middleware writes.
const nativeObjectStore = FakeTransaction.prototype.objectStore

function trackWritableStores(db: CogniaDB) {
  const prototype = FakeTransaction.prototype
  if (!(db.backendDB() instanceof FakeDatabase) || prototype.objectStore !== nativeObjectStore)
    return
  const stores = new Set<string>()
  const pending = new WeakMap<IDBTransaction, Set<string>>()
  const observe = function (this: IDBTransaction, name: string) {
    const store = nativeObjectStore.call(this, name)
    if (this.db.name === db.name && this.mode === "readwrite") {
      // Ignore aborted writes and the restore transaction's own middleware
      // reads. Only earlier transactions have committed at the barrier.
      if (!pending.has(this)) {
        const names = new Set<string>()
        pending.set(this, names)
        this.addEventListener(
          "complete",
          () => {
            for (const touched of names) stores.add(touched)
          },
          { once: true }
        )
      }
      pending.get(this)!.add(store.name)
    }
    return store
  }
  prototype.objectStore = observe
  return (current?: CogniaDB) => {
    if (prototype.objectStore !== observe) return
    prototype.objectStore = nativeObjectStore
    if (current === db) return stores
  }
}

async function restoreDatabase(
  db: CogniaDB,
  snapshots: readonly TableSnapshot[],
  stopTracking?: ReturnType<typeof trackWritableStores>
): Promise<void> {
  await db.transaction("rw", db.tables, async (tx) => {
    // Creating a transaction only queues it. Wait for its first request before
    // detaching the observer so earlier transactions can finish writing.
    if (stopTracking && tx.idbtrans instanceof FakeTransaction) {
      await new Promise<void>((resolve, reject) => {
        const request = nativeObjectStore.call(tx.idbtrans, "settings").getKey(0)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
    }
    const writable = stopTracking?.(db)
    const tables = db.tables.filter((table) => !writable || writable.has(table.name))
    // Most stores are empty. Check the actual stores (including raw IDB writes)
    // under the same write lock, then run Dexie's delete hooks only for rows
    // that need removing. fake-indexeddb answers unbounded counts from size.
    const counts = await Promise.all(
      tables.map(
        (table) =>
          new Promise<number>((resolve, reject) => {
            const request = tx.idbtrans.objectStore(table.name).count()
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
          })
      )
    )
    await Promise.all(tables.filter((_, i) => counts[i] > 0).map((table) => table.clear()))
    await Promise.all(
      snapshots
        .filter(
          (snapshot) => snapshot.values.length > 0 && (!writable || writable.has(snapshot.name))
        )
        .map((snapshot) => db.table(snapshot.name).bulkPut(snapshot.values))
    )
  })
}

function createFixture(options: DbTestFixtureOptions, recreate: boolean): DbTestFixture {
  const seeded = options.seeded ?? true
  const emptyTables = [...new Set(options.emptyTables ?? [])]
  const cleanups = new Set<() => void | Promise<void>>()
  let releaseRuntime: (() => void) | null = null
  let snapshots: TableSnapshot[] | null = null
  let poisoned: unknown = null
  let stopTracking: ReturnType<typeof trackWritableStores>

  const runCleanups = async () => {
    const pending = [...cleanups].reverse()
    cleanups.clear()
    const errors: unknown[] = []
    for (const cleanup of pending) {
      try {
        await cleanup()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, "Database test fixture cleanup failed")
  }

  const resetDatabaseCaches = async (db: CogniaDB) => {
    const [messages, egress, marks, registered] = await Promise.all([
      import("./messages"),
      import("@/lib/execution/personal-egress"),
      import("@/lib/execution/personal-marks"),
      // Modules above the data layer (memory's operation ledger) register
      // their resets rather than being imported here.
      import("./database-cache-reset"),
    ])
    marks.__resetPersonalMarksForDatabase?.(db)
    egress.__resetPersonalEgressForDatabase?.(db)
    messages.__resetMessageSnapshotsForDatabase?.(db)
    registered.resetRegisteredDatabaseCaches(db)
  }

  const deleteCurrentDatabase = async () => {
    stopTracking?.()
    stopTracking = undefined
    try {
      const db = getDb()
      await resetDatabaseCaches(db)
      await db.delete()
      return db.name
    } finally {
      __resetDbForTesting()
    }
  }

  const openBaseline = async () => {
    const deletedName = await deleteCurrentDatabase()
    // Resetting the singleton after an account switch selects the default
    // database. Its previous rows also need to go before we start a new test.
    if (getDb().name !== deletedName) await deleteCurrentDatabase()
    const db = getDb()
    if (seeded) {
      await whenSeeded()
      await clearTables(db, emptyTables)
    } else {
      __markEmptyDbSeededForTesting()
      await db.open()
    }
    return db
  }

  return {
    async initialize() {
      if (releaseRuntime) throw new Error("Database test fixture is already initialized")
      releaseRuntime = __enableDbRuntimeForTesting()
      try {
        const db = await openBaseline()
        snapshots = seeded && !recreate ? await captureDatabase(db) : []
        if (!recreate) stopTracking = trackWritableStores(db)
      } catch (error) {
        try {
          await deleteCurrentDatabase()
        } finally {
          releaseRuntime()
          releaseRuntime = null
        }
        throw error
      }
    },

    async restore() {
      if (poisoned) throw new Error("Database test fixture cannot recover after a failed restore")
      if (!releaseRuntime || !snapshots) {
        throw new Error("Database test fixture must be initialized before restore")
      }

      try {
        await runCleanups()
        if (recreate) {
          await openBaseline()
          return
        }
        const db = getDb()
        await resetDatabaseCaches(db)
        if (!db.isOpen()) {
          stopTracking?.()
          stopTracking = undefined
        }
        db.close()
        await db.open()
        await restoreDatabase(db, snapshots, stopTracking)
        evictLiveQueryCache(db.name)
        stopTracking = trackWritableStores(db)
      } catch (error) {
        poisoned = error
        await deleteCurrentDatabase()
        throw error
      }
    },

    async dispose() {
      if (!releaseRuntime) return
      try {
        const errors: unknown[] = []
        try {
          await runCleanups()
        } catch (error) {
          errors.push(error)
        }
        try {
          await deleteCurrentDatabase()
        } catch (error) {
          errors.push(error)
        }
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) {
          throw new AggregateError(errors, "Database test fixture disposal failed")
        }
      } finally {
        snapshots = null
        poisoned = null
        releaseRuntime()
        releaseRuntime = null
      }
    },

    registerCleanup(cleanup) {
      if (!releaseRuntime) {
        throw new Error("Database test fixture must be initialized before registering cleanup")
      }
      cleanups.add(cleanup)
      return () => cleanups.delete(cleanup)
    },
  }
}

export function createDbTestFixture(options: DbTestFixtureOptions = {}): DbTestFixture {
  return createFixture(options, false)
}

/** Register suite lifetime hooks while preserving the order of each test's setup. */
export function setupDbTestFixture(options: DbTestFixtureOptions = {}): DbTestFixture["restore"] {
  const fixture = createDbTestFixture(options)
  beforeAll(fixture.initialize)
  afterAll(fixture.dispose)
  return fixture.restore
}

/** Full database isolation for suites that exercise generated keys or account selection. */
export function createRecreatedDbTestFixture(options: DbTestFixtureOptions = {}): DbTestFixture {
  return createFixture(options, true)
}
