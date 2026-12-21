import Dexie from "dexie"
import { createMutex } from "@cognia/primitives"

import {
  CURRENT_SCHEMA,
  getDb,
  recreateActiveDatabaseForSchemaUpgrade,
  type CogniaDB,
  whenSeeded,
} from "./schema"
import { assertStorageLayoutSupported, writeStorageLayoutMarker } from "./storage-layout"
import { ensureSessionListReady } from "./session-list"

export interface DatabaseBootResult {
  databaseName: string
  /** True only when a legacy DB whose physical version exceeded `CURRENT_SCHEMA_VERSION` needed core-store repair. */
  repairedCoreSchema: boolean
}

export interface DatabaseBootDependencies {
  getDatabase: () => CogniaDB
  recreateDatabase: () => CogniaDB
  verifyCoreSchema: (database: CogniaDB, requiredStoreNames: readonly string[]) => void
  /** Refuses a database written by an older storage layout. See `storage-layout.ts`. */
  assertLayoutSupported: (databaseName: string) => Promise<void>
  markLayout: (database: CogniaDB) => Promise<void>
  prepareSessionList: (database: CogniaDB) => Promise<void>
  seed: () => Promise<void>
}

const defaultDependencies: DatabaseBootDependencies = {
  getDatabase: getDb,
  recreateDatabase: recreateActiveDatabaseForSchemaUpgrade,
  verifyCoreSchema: assertCoreSchemaReady,
  assertLayoutSupported: assertStorageLayoutSupported,
  markLayout: writeStorageLayoutMarker,
  prepareSessionList: ensureSessionListReady,
  seed: whenSeeded,
}

const bootByDatabase = new WeakMap<CogniaDB, Promise<DatabaseBootResult>>()
// Only explicit schema removals are authoritative. Unknown physical stores
// (such as pre-cutover legacy `<pluginId>:*` stores kept read-only until
// Phase 4 retirement) are preserved untouched.
const retiredStoreNames = Object.keys(CURRENT_SCHEMA).filter(
  (name) => CURRENT_SCHEMA[name] === null
)
const bootMutexByDatabaseName = new Map<string, ReturnType<typeof createMutex>>()
const DATABASE_BOOT_LOCK_PREFIX = "cognia-database-boot:"

interface DatabaseBootLockManager {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

function runDatabaseBootExclusive<T>(
  databaseName: string,
  operation: () => Promise<T>
): Promise<T> {
  let mutex = bootMutexByDatabaseName.get(databaseName)
  if (!mutex) {
    mutex = createMutex()
    bootMutexByDatabaseName.set(databaseName, mutex)
  }
  return mutex.runExclusive(() => {
    const locks = (globalThis as { navigator?: { locks?: DatabaseBootLockManager } }).navigator
      ?.locks
    if (!locks?.request) return operation()
    return locks.request(`${DATABASE_BOOT_LOCK_PREFIX}${databaseName}`, operation)
  })
}

/**
 * Self-heal a legacy database whose physical IndexedDB version was previously
 * pushed above `CURRENT_SCHEMA_VERSION` by pre-isolation plugin schema bumps.
 *
 * On every new or healthy database, all core stores are already present and
 * zero retired stores exist, so this returns `false` with zero close/reopen.
 * Only when a skipped core store is missing or a retired core store lingers
 * does it perform one clean explicit bump on a fresh `CogniaDB` instance while
 * retaining any unknown physical stores (e.g., legacy `<pluginId>:*` data
 * awaiting lazy cutover).
 */
async function ensureCoreSchemaMaterialized(
  database: CogniaDB,
  requiredStoreNames: readonly string[],
  recreateDatabase: () => CogniaDB
): Promise<boolean> {
  const backend = database.backendDB()
  const physicalStores = new Set(Array.from(backend.objectStoreNames))
  const missingCore = requiredStoreNames.filter((name) => !physicalStores.has(name))
  const lingeringRetired = retiredStoreNames.filter((name) => physicalStores.has(name))

  if (missingCore.length === 0 && lingeringRetired.length === 0) {
    return false
  }

  // Preserve unknown physical stores (e.g., legacy `<pluginId>:*` stores) so
  // Dexie's explicit upgrade never drops unmigrated data.
  const retained: Record<string, string> = {}
  const known = new Set([...requiredStoreNames, ...lingeringRetired, "$meta"])
  const unknown = [...physicalStores].filter((name) => !known.has(name))
  if (unknown.length > 0) {
    const physical = new Dexie(database.name)
    try {
      await physical.open()
      for (const name of unknown) {
        const { primKey, indexes } = physical.table(name).schema
        retained[name] = [primKey.src, ...indexes.map((index) => index.src)].join(", ")
      }
    } finally {
      physical.close()
    }
  }

  const nativeVerno = Math.round(backend.version / 10)
  const nextVersion = Math.max(database.verno, nativeVerno) + 1
  database.close()

  const repaired = recreateDatabase()
  if (repaired.name !== database.name) {
    throw new Error(`Schema repair database changed (${database.name} → ${repaired.name})`)
  }
  const patch: Record<string, string | null> = {
    ...retained,
    ...Object.fromEntries(lingeringRetired.map((name) => [name, null])),
  }
  repaired.version(nextVersion).stores(patch)
  await repaired.open()
  return true
}

/**
 * Prepare the selected account/target database before any feature initializer
 * is allowed to consume it.
 *
 * Plugin tables now live in isolated per-(accountDb, pluginId) sibling DBs
 * (`lib/plugin/dexie/plugin-db-manager.ts`), so normal boot opens `CogniaDB`
 * **exactly once** with its static core schema — zero close→recreate→reopen.
 * Concurrent callers share one ordered open → projection → seed attempt. A
 * rejection is evicted so account unlock can retry without reusing a
 * permanently rejected promise.
 */
export function ensureActiveDatabaseReady(
  dependencies: DatabaseBootDependencies = defaultDependencies
): Promise<DatabaseBootResult> {
  const database = dependencies.getDatabase()
  const existing = bootByDatabase.get(database)
  if (existing) return existing

  const attempt = runDatabaseBootExclusive(database.name, async () => {
    // Capture static core store names before opening so we can detect a legacy
    // elevated physical version that skipped a core migration.
    const requiredStoreNames = database.tables.map((table) => table.name)
    // BEFORE the open, not after: opening is what would upgrade an older
    // database past the point where its layout can still be identified.
    await dependencies.assertLayoutSupported(database.name)
    await database.open()
    await dependencies.markLayout(database)

    const repairedCoreSchema =
      typeof database.backendDB === "function" && database.backendDB()
        ? await ensureCoreSchemaMaterialized(
            database,
            requiredStoreNames,
            dependencies.recreateDatabase
          )
        : false

    const active = dependencies.getDatabase()
    if (active.name !== database.name) {
      throw new Error(
        `Active database changed during boot (${database.name} → ${active.name}); retry required.`
      )
    }
    dependencies.verifyCoreSchema(active, requiredStoreNames)
    await dependencies.prepareSessionList(active)
    await dependencies.seed()
    return { databaseName: active.name, repairedCoreSchema }
  })

  bootByDatabase.set(database, attempt)
  void attempt.catch(() => {
    if (bootByDatabase.get(database) === attempt) bootByDatabase.delete(database)
  })
  return attempt
}

/** Fail closed if static core stores are missing or explicitly retired stores remain on disk. */
export function assertCoreSchemaReady(
  database: CogniaDB,
  requiredStoreNames: readonly string[] = database.tables.map((table) => table.name)
): void {
  const declaredNativeVersion = Math.round(database.verno * 10)
  const backend = database.backendDB()
  if (backend.version < declaredNativeVersion) {
    throw new Error(
      `Database ${database.name} native version ${backend.version} is below declared version ${declaredNativeVersion}.`
    )
  }

  const dexieTables = new Set(database.tables.map((table) => table.name))
  const nativeTables = new Set(Array.from(backend.objectStoreNames))
  const retired = retiredStoreNames.filter((name) => nativeTables.has(name))
  if (retired.length > 0) {
    throw new Error(
      `Database ${database.name} still contains retired stores: ${retired.join(", ")}`
    )
  }
  const missing = requiredStoreNames.filter(
    (name) => !dexieTables.has(name) || !nativeTables.has(name)
  )
  if (missing.length > 0) {
    throw new Error(
      `Database ${database.name} is missing required core stores: ${missing.join(", ")}`
    )
  }
}
