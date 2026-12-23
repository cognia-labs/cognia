/**
 * Lifecycle manager for isolated per-(mainDatabaseName, pluginId) Dexie
 * databases (`<mainDatabaseName>-plugin-<slug>-<hash16>-v1`).
 *
 * Replaces live schema mutations on the shared 397-table `CogniaDB`:
 *  - Each plugin with `manifest.dexie.tables` gets its own tiny IndexedDB
 *    owning its `<pluginId>:<table>` stores plus the 3 internal host stores
 *    (`pluginDexieMeta`, `pluginDataSnapshots`, `pluginDataSnapshotRows`) so
 *    ADR-0258 migrations, pre-migration snapshots, and rollbacks commit in one
 *    single-database transaction.
 *  - Attaches `createEncryptedContentMiddleware` (explicit `shouldEncryptTable`
 *    policy via `AccountContentCipher.deriveSiblingCipher`) and
 *    `createOrderedStoreRequestsMiddleware` for every `cognia-account-*` DB.
 *  - Coordinates multi-tab upgrades via per-plugin Web Lock + `versionchange`
 *    auto-yield, while retaining last-applied schemas in memory so mounted
 *    `useLiveQuery` hooks can reconstruct handles synchronously.
 *  - Registers into `lib/db/plugin-databases.ts`'s foundation closer registry
 *    and subscribes to `onActiveDatabaseChange` so account lock/switch/delete
 *    immediately closes and evicts every plugin handle.
 */

import Dexie from "dexie"
import type { PluginManifestDexieBlock } from "@cognia/plugin-contract/types/plugin/index"
import { createMutex } from "@cognia/primitives"
import { shouldEncryptPluginDbTable } from "@/lib/data-governance/plugin-db-catalog"
import { createEncryptedContentMiddleware } from "@/lib/db/encrypted-content-middleware"
import { createOrderedStoreRequestsMiddleware } from "@/lib/db/ordered-store-requests"
import { listPluginDataSnapshots } from "@/lib/db/plugin-data-snapshots"
import { registerPluginDatabaseCloser } from "@/lib/db/plugin-databases"
import { activeDatabaseName, getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import { isPluginDatabaseOf, pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import { toNamespacedTableName, MAX_TABLES_PER_PLUGIN } from "./namespace"
import { runLegacyPluginCutover } from "./legacy-cutover"

/** Internal host stores present in every per-plugin IndexedDB (version >= 1). */
export const PLUGIN_DB_INTERNAL_STORES = {
  pluginDexieMeta: "&pluginId, appliedAt",
  pluginDataSnapshots: "&id, pluginId",
  pluginDataSnapshotRows: "[snapshotId+table+chunk], snapshotId",
} as const

/** Authoritative per-plugin ledger stored inside the plugin's own DB. */
export interface PluginLocalMetaRow {
  pluginId: string
  tableNames: string[]
  tableSchemas?: Record<string, string>
  schemaFingerprint?: string
  dexieVersion: number
  appliedMigrationVersion?: number
  appliedAt: number
  /**
   * Tables an installed version stopped declaring, by the data version that
   * did. Kept while a snapshot can still bring them back ({@link reclaimRetiredTables}).
   */
  retiredTables?: Record<string, number>
  cutoverState?: "in_progress" | "completed"
  cutoverCompletedAt?: number
}

/** Lightweight discovery directory row kept in `CogniaDB.pluginDexieMeta`. */
export interface PluginDexieDirectoryRow {
  pluginId: string
  tableNames: string[]
  dexieVersion: number
  appliedAt: number
  schemaFingerprint?: string
  appliedMigrationVersion?: number
  storageBackend?: "legacy-shared" | "dedicated-v1"
  dbName?: string
  cutoverCompletedAt?: number
}

interface SchemaLockManager {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

interface CachedSchemaSpec {
  version: number
  tableSchemas: Record<string, string>
}

const PLUGIN_DB_LOCK_PREFIX = "cognia-plugin-db:"
const mutexByDbName = new Map<string, ReturnType<typeof createMutex>>()
const cachedDbs = new Map<string, Dexie>()
const knownSchemas = new Map<string, CachedSchemaSpec>()
const inflightOpens = new Map<string, Promise<Dexie | null>>()

/** Serialize operations on one per-plugin DB across this realm and same-origin tabs/webviews. */
export function runPluginDbExclusive<T>(
  pluginDbName: string,
  operation: () => Promise<T>
): Promise<T> {
  let mutex = mutexByDbName.get(pluginDbName)
  if (!mutex) {
    mutex = createMutex()
    mutexByDbName.set(pluginDbName, mutex)
  }
  return mutex.runExclusive(() => {
    const locks = (globalThis as { navigator?: { locks?: SchemaLockManager } }).navigator?.locks
    if (!locks?.request) return operation()
    return locks.request(`${PLUGIN_DB_LOCK_PREFIX}${pluginDbName}`, operation)
  })
}

/** Compute deterministic SHA-256 hex digest over sorted `[name, schema]` pairs. */
export async function computePluginSchemaFingerprint(
  dexieBlock: PluginManifestDexieBlock
): Promise<string> {
  const schemas = dexieBlock.tables
    .map(({ name, schema }) => [name, schema] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(schemas))
  )
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function evictCachedHandle(dbName: string, expected?: Dexie): void {
  const current = cachedDbs.get(dbName)
  if (!current) return
  if (expected && current !== expected) return
  cachedDbs.delete(dbName)
}

function closeAndEvictPluginDb(dbName: string, forgetSchema = false): void {
  const current = cachedDbs.get(dbName)
  if (current) {
    cachedDbs.delete(dbName)
    try {
      current.close()
    } catch {
      // Best-effort close.
    }
  }
  if (forgetSchema) knownSchemas.delete(dbName)
}

/** Close and evict every cached plugin DB handle owned by `mainDatabaseName`. */
export function closeAllPluginDbsForMain(mainDatabaseName: string): void {
  for (const dbName of [...cachedDbs.keys()]) {
    if (isPluginDatabaseOf(dbName, mainDatabaseName)) {
      closeAndEvictPluginDb(dbName, true)
    }
  }
  for (const dbName of [...knownSchemas.keys()]) {
    if (isPluginDatabaseOf(dbName, mainDatabaseName)) {
      knownSchemas.delete(dbName)
    }
  }
}

/** Test-only: close and clear every cached plugin DB handle across all accounts. */
export function __resetPluginDbManagerForTesting(): void {
  for (const dbName of [...cachedDbs.keys()]) {
    closeAndEvictPluginDb(dbName, true)
  }
  knownSchemas.clear()
  inflightOpens.clear()
  mutexByDbName.clear()
}

// Register into foundation closer registry so storage-layout / target-registry /
// account-store / StorageManager can release live handles before Dexie.delete().
if (typeof registerPluginDatabaseCloser === "function") {
  registerPluginDatabaseCloser((dbName) => {
    closeAndEvictPluginDb(dbName, true)
  })
}

// Close and evict handles whenever the active account or target DB changes.
if (typeof onActiveDatabaseChange === "function") {
  onActiveDatabaseChange((_nextName, prevName) => {
    closeAllPluginDbsForMain(prevName)
  })
}

function buildPluginDexieInstance(
  mainDatabaseName: string,
  pluginId: string,
  version: number,
  tableSchemas: Record<string, string>,
  cache = true
): Dexie {
  const dbName = pluginDatabaseName(mainDatabaseName, pluginId)
  const db = new Dexie(dbName)
  if (mainDatabaseName.startsWith("cognia-account-")) {
    db.use(
      createEncryptedContentMiddleware(dbName, {
        shouldEncryptTable: shouldEncryptPluginDbTable,
      })
    )
    db.use(createOrderedStoreRequestsMiddleware(shouldEncryptPluginDbTable))
  }
  db.version(version).stores({
    ...PLUGIN_DB_INTERNAL_STORES,
    ...tableSchemas,
  })
  // Yield cleanly to another tab/webview upgrading this plugin's DB, while
  // keeping `knownSchemas` populated so `useLiveQuery` reconstructs synchronously.
  db.on("versionchange", () => {
    db.close()
    evictCachedHandle(dbName, db)
  })
  if (cache) {
    const previous = cachedDbs.get(dbName)
    if (previous && previous !== db) {
      try {
        previous.close()
      } catch {
        // Best-effort close of superseded handle.
      }
    }
    cachedDbs.set(dbName, db)
    knownSchemas.set(dbName, { version, tableSchemas: { ...tableSchemas } })
  }
  return db
}

/**
 * Open a new handle and leave it cached. While it opens, synchronous callers
 * share it; if it does not open, the cache goes back to the schema on disk, so
 * a refused upgrade never outlives the call that asked for it.
 */
async function openPluginDexieInstance(
  mainDatabaseName: string,
  pluginId: string,
  version: number,
  tableSchemas: Record<string, string>
): Promise<Dexie> {
  const dbName = pluginDatabaseName(mainDatabaseName, pluginId)
  const previous = knownSchemas.get(dbName)
  const db = buildPluginDexieInstance(mainDatabaseName, pluginId, version, tableSchemas)
  try {
    await db.open()
    return db
  } catch (error) {
    if (cachedDbs.get(dbName) === db) {
      closeAndEvictPluginDb(dbName, true)
      if (previous) knownSchemas.set(dbName, previous)
    }
    throw error
  }
}

/**
 * Synchronously obtain a schema-declared `Dexie` handle for `(mainDatabaseName,
 * pluginId)` — required by mounted `useLiveQuery` observers inside `ctx.dexie`.
 *
 * After a `versionchange` eviction, synchronously reconstructs an unopened,
 * schema-declared instance from `knownSchemas` so Dexie auto-opens on the next
 * live query without throwing. When neither handle nor schema is cached yet,
 * returns an UNCACHED minimal instance so `cachedDbs` / `knownSchemas` are
 * never poisoned before `openExistingPluginDb` / `ensurePluginDbSchema` inspects disk.
 */
export function getPluginDbSync(mainDatabaseName: string, pluginId: string): Dexie {
  const dbName = pluginDatabaseName(mainDatabaseName, pluginId)
  const cached = cachedDbs.get(dbName)
  if (cached) return cached
  const spec = knownSchemas.get(dbName)
  if (spec) {
    return buildPluginDexieInstance(mainDatabaseName, pluginId, spec.version, spec.tableSchemas)
  }
  return buildPluginDexieInstance(mainDatabaseName, pluginId, 1, {}, false)
}

/** Convenience resolver bound to the currently active `CogniaDB` name. */
export function getActivePluginDbSync(pluginId: string): Dexie {
  return getPluginDbSync(activeDatabaseName(), pluginId)
}

function readSchemaFromPhysicalDexie(probe: Dexie, pluginId: string): Record<string, string> {
  const prefix = `${pluginId}:`
  const schemas: Record<string, string> = {}
  for (const table of probe.tables) {
    if (!table.name.startsWith(prefix)) continue
    const { primKey, indexes } = table.schema
    schemas[table.name] = [primKey.src, ...indexes.map((index) => index.src)].join(", ")
  }
  return schemas
}

async function inspectExistingPluginDb(
  dbName: string,
  pluginId: string
): Promise<{ version: number; tableSchemas: Record<string, string> } | null> {
  if (!(await Dexie.exists(dbName))) return null
  const probe = new Dexie(dbName)
  probe.on("versionchange", () => probe.close())
  try {
    await probe.open()
    const nativeVerno = Math.max(1, Math.round(probe.backendDB().version / 10))
    const physicalSchemas = readSchemaFromPhysicalDexie(probe, pluginId)
    let storedSchemas: Record<string, string> = {}
    if (probe.tables.some((t) => t.name === "pluginDexieMeta")) {
      const meta = (await probe.table("pluginDexieMeta").get(pluginId)) as
        PluginLocalMetaRow | undefined
      if (meta?.tableSchemas) storedSchemas = meta.tableSchemas
    }
    return {
      version: nativeVerno,
      tableSchemas: { ...storedSchemas, ...physicalSchemas },
    }
  } finally {
    try {
      probe.close()
    } catch {
      // ignore
    }
  }
}

/**
 * Open an already-existing per-plugin DB for `pluginId` without requiring the
 * plugin's manifest to be loaded (supports disabled & uninstalled-with-keep
 * plugins in Settings, rollback, storage telemetry, and `clearPluginTables`).
 *
 * Deduplicates concurrent opens per `dbName` so racing callers never leak
 * orphaned IDB connections or overwrite a newer schema handle. Returns `null`
 * when no dedicated per-plugin DB exists yet for `(mainDbName, pluginId)`.
 */
export async function openExistingPluginDb(
  mainDatabaseName: string,
  pluginId: string
): Promise<Dexie | null> {
  if (!mainDatabaseName || !pluginId) return null
  const dbName = pluginDatabaseName(mainDatabaseName, pluginId)
  const cached = cachedDbs.get(dbName)
  if (cached) {
    if (!cached.isOpen()) await cached.open()
    return cached
  }
  const existingInflight = inflightOpens.get(dbName)
  if (existingInflight) return existingInflight

  const pending = (async () => {
    const inspected = await inspectExistingPluginDb(dbName, pluginId)
    if (!inspected) return null
    // Re-check cache in case a concurrent schema bump populated it while we probed.
    const raced = cachedDbs.get(dbName)
    if (raced) {
      if (!raced.isOpen()) await raced.open()
      return raced
    }
    return openPluginDexieInstance(
      mainDatabaseName,
      pluginId,
      inspected.version,
      inspected.tableSchemas
    )
  })()

  inflightOpens.set(dbName, pending)
  try {
    return await pending
  } finally {
    if (inflightOpens.get(dbName) === pending) inflightOpens.delete(dbName)
  }
}

async function upsertDirectoryRow(
  mainDb: Dexie,
  pluginId: string,
  pluginDbName: string,
  tableNames: string[],
  dexieVersion: number,
  fingerprint?: string,
  appliedMigrationVersion?: number,
  cutoverCompletedAt?: number
): Promise<void> {
  if (!mainDb.isOpen()) await mainDb.open()
  if (!mainDb.tables.some((t) => t.name === "pluginDexieMeta")) return
  const table = mainDb.table<PluginDexieDirectoryRow, string>("pluginDexieMeta")
  await mainDb.transaction("rw", table, async () => {
    const existing = await table.get(pluginId)
    await table.put({
      ...existing,
      pluginId,
      tableNames,
      ...(fingerprint ? { schemaFingerprint: fingerprint } : {}),
      ...(appliedMigrationVersion !== undefined ? { appliedMigrationVersion } : {}),
      ...(cutoverCompletedAt !== undefined ? { cutoverCompletedAt } : {}),
      dexieVersion,
      appliedAt: Date.now(),
      storageBackend: "dedicated-v1",
      dbName: pluginDbName,
    })
  })
}

/** An index spec without its flags, which is also the name Dexie gives it. */
const indexName = (spec: string) => spec.replace(/[&*\s]/g, "")

/**
 * `declared`, with the unique indexes `existing` does not already enforce left
 * non-unique. Dexie builds indexes before a migration can run, so a new unique
 * index over rows that still repeat a value would abort the upgrade the
 * migration needs to clean them.
 */
function deferNewUniqueIndexes(
  declared: string,
  existing: string
): { schema: string; deferred: string[] } {
  const enforced = new Set(
    existing
      .split(",")
      .filter((spec) => spec.includes("&"))
      .map(indexName)
  )
  const deferred: string[] = []
  const [primaryKey, ...indexes] = declared.split(",").map((spec) => spec.trim())
  const relaxed = indexes.map((spec) => {
    if (!spec.includes("&") || enforced.has(indexName(spec))) return spec
    deferred.push(indexName(spec))
    return spec.replace("&", "")
  })
  return { schema: [primaryKey, ...relaxed].join(", "), deferred }
}

async function bumpPluginDbStores(
  mainDatabaseName: string,
  pluginId: string,
  currentDb: Dexie,
  mergedSchemas: Record<string, string>
): Promise<Dexie> {
  if (!currentDb.isOpen()) await currentDb.open()
  const nativeVerno = Math.max(1, Math.round(currentDb.backendDB().version / 10))
  const nextVersion = Math.max(currentDb.verno, nativeVerno) + 1
  const dbName = currentDb.name
  closeAndEvictPluginDb(dbName, false)
  return openPluginDexieInstance(mainDatabaseName, pluginId, nextVersion, mergedSchemas)
}

/**
 * Ensure `(mainDatabaseName, pluginId)` has its isolated `PluginDexieDB`
 * created, cut over from any legacy `CogniaDB` stores (zero `CogniaDB` reopen),
 * and schema-synced with `dexieBlock`.
 *
 * While `currentVersion` still has data migrations to run, a unique index it
 * adds to an existing table is created without its constraint and the schema
 * is not recorded as applied. {@link settlePluginDbSchema} enforces it once
 * the migrations have committed.
 */
export async function ensurePluginDbSchema(
  mainDb: Dexie,
  pluginId: string,
  dexieBlock: PluginManifestDexieBlock,
  options: { currentVersion?: number } = {}
): Promise<Dexie> {
  if (dexieBlock.tables.length > MAX_TABLES_PER_PLUGIN) {
    throw new Error(
      `Plugin "${pluginId}" declares ${dexieBlock.tables.length} tables, exceeding the maximum of ${MAX_TABLES_PER_PLUGIN}`
    )
  }

  const mainDatabaseName = mainDb.name
  const dbName = pluginDatabaseName(mainDatabaseName, pluginId)

  return runPluginDbExclusive(dbName, async () => {
    const fingerprint = await computePluginSchemaFingerprint(dexieBlock)
    const declaredSchemas: Record<string, string> = {}
    const namespacedNames: string[] = []
    for (const t of dexieBlock.tables) {
      const ns = toNamespacedTableName(pluginId, t.name)
      declaredSchemas[ns] = t.schema
      namespacedNames.push(ns)
    }

    let db = await openExistingPluginDb(mainDatabaseName, pluginId)
    let schemasByStore: Record<string, string> = {}
    const deferredIndexes: string[] = []
    // The dedicated DB can exist without a ledger (an interrupted restore), so
    // the registration is looked for in both.
    const hadPriorRegistration = Boolean(await readAuthoritativePluginMeta(mainDb, pluginId))

    if (!db) {
      // Brand-new plugin DB: create at v1 directly with all declared stores —
      // zero close→bump→reopen!
      schemasByStore = { ...declaredSchemas }
      db = await openPluginDexieInstance(mainDatabaseName, pluginId, 1, schemasByStore)
    } else {
      const cachedSpec = knownSchemas.get(dbName)
      schemasByStore = { ...(cachedSpec?.tableSchemas ?? {}) }
      const localMeta = await db.table<PluginLocalMetaRow, string>("pluginDexieMeta").get(pluginId)
      const liveTables = new Set(db.tables.map((t) => t.name))
      const physicalStores = new Set(Array.from(db.backendDB().objectStoreNames))
      const allLiveAndPhysical = namespacedNames.every(
        (name) => liveTables.has(name) && physicalStores.has(name)
      )
      const schemaMatches = localMeta?.schemaFingerprint === fingerprint && allLiveAndPhysical

      if (!schemaMatches) {
        const nextSchemas = { ...schemasByStore, ...declaredSchemas }
        const migrationsPending =
          options.currentVersion !== undefined &&
          localMeta?.appliedMigrationVersion !== undefined &&
          localMeta.appliedMigrationVersion < options.currentVersion
        for (const [name, declared] of Object.entries(declaredSchemas)) {
          if (!migrationsPending || !physicalStores.has(name)) continue
          const relaxed = deferNewUniqueIndexes(declared, schemasByStore[name] ?? "")
          if (relaxed.deferred.length === 0) continue
          nextSchemas[name] = relaxed.schema
          deferredIndexes.push(...relaxed.deferred.map((index) => `${name}.${index}`))
        }
        schemasByStore = nextSchemas
        db = await bumpPluginDbStores(mainDatabaseName, pluginId, db, schemasByStore)
      }
    }

    // Run zero-reopen lazy cutover from legacy CogniaDB stores if not yet done.
    await runLegacyPluginCutover({
      mainDb,
      pluginDb: db,
      pluginId,
      ensureStores: async (missingSchemas) => {
        schemasByStore = { ...schemasByStore, ...missingSchemas }
        db = await bumpPluginDbStores(mainDatabaseName, pluginId, db!, schemasByStore)
        return db
      },
    })

    const metaTable = db.table<PluginLocalMetaRow, string>("pluginDexieMeta")
    const dexieVersion = db.verno
    // One transaction: another window can commit a data migration at any point
    // before it, and writing back a ledger read earlier would undo its version
    // and run the same migration twice.
    const ledger = await db.transaction("rw", metaTable, async () => {
      const current = await metaTable.get(pluginId)
      const tableNames = [...new Set([...(current?.tableNames ?? []), ...namespacedNames])]
      // Only baseline `currentVersion` on a genuinely fresh registration so a
      // legacy pre-ledger plugin keeps `appliedMigrationVersion === undefined`
      // for `loadPluginInner`'s `baselinePluginMigrationVersion` path.
      const appliedMigrationVersion =
        current?.appliedMigrationVersion ??
        (hadPriorRegistration ? undefined : options.currentVersion)
      const { schemaFingerprint: _previous, ...kept } = current ?? {}
      const next: PluginLocalMetaRow = {
        ...kept,
        pluginId,
        tableNames,
        tableSchemas: { ...(current?.tableSchemas ?? {}), ...schemasByStore },
        ...(deferredIndexes.length === 0 ? { schemaFingerprint: fingerprint } : {}),
        dexieVersion,
        ...(appliedMigrationVersion !== undefined ? { appliedMigrationVersion } : {}),
        retiredTables: retireUndeclaredTables(
          current?.retiredTables,
          tableNames.filter((name) => !namespacedNames.includes(name)),
          options.currentVersion
        ),
        appliedAt: Date.now(),
      }
      await metaTable.put(next)
      return next
    })

    knownSchemas.set(dbName, { version: dexieVersion, tableSchemas: { ...ledger.tableSchemas } })

    // Keep CogniaDB lightweight discovery directory in sync (ordinary write, no schema bump).
    await upsertDirectoryRow(
      mainDb,
      pluginId,
      dbName,
      ledger.tableNames,
      dexieVersion,
      ledger.schemaFingerprint,
      ledger.appliedMigrationVersion,
      ledger.cutoverCompletedAt
    )
    return db
  })
}

/** The retired-table ledger after a version that declares every table but `undeclared`. */
function retireUndeclaredTables(
  retired: Record<string, number> | undefined,
  undeclared: readonly string[],
  version: number | undefined
): Record<string, number> {
  const next: Record<string, number> = {}
  for (const name of undeclared) {
    const since = retired?.[name] ?? version
    if (since !== undefined) next[name] = since
  }
  return next
}

/**
 * Finish what {@link ensurePluginDbSchema} left open for the data migrations:
 * enforce the unique indexes it deferred, and drop the tables nothing can
 * bring back any more. Call it after the migrations committed.
 */
export async function settlePluginDbSchema(
  mainDb: Dexie,
  pluginId: string,
  dexieBlock: PluginManifestDexieBlock,
  options: { currentVersion?: number } = {}
): Promise<void> {
  const db = await openExistingPluginDb(mainDb.name, pluginId)
  const ledger = await db?.table<PluginLocalMetaRow, string>("pluginDexieMeta").get(pluginId)
  if (!ledger) return
  if (ledger.schemaFingerprint === undefined) {
    try {
      await ensurePluginDbSchema(mainDb, pluginId, dexieBlock, options)
    } catch (error) {
      throw new Error(
        `Plugin "${pluginId}" declares unique indexes its data does not satisfy after migrating it`,
        { cause: error }
      )
    }
  }
  if (Object.keys(ledger.retiredTables ?? {}).length > 0) {
    await reclaimRetiredTables(mainDb, pluginId)
  }
}

/**
 * Drop the tables an earlier version retired once no rollback can use them: a
 * later data migration has run since, and no kept snapshot holds their rows.
 * Without this a plugin that renames tables grows forever.
 */
async function reclaimRetiredTables(mainDb: Dexie, pluginId: string): Promise<void> {
  const dbName = pluginDatabaseName(mainDb.name, pluginId)
  await runPluginDbExclusive(dbName, async () => {
    const db = await openExistingPluginDb(mainDb.name, pluginId)
    const ledger = await db?.table<PluginLocalMetaRow, string>("pluginDexieMeta").get(pluginId)
    if (!db || !ledger?.retiredTables) return
    const recoverable = new Set(
      (await listPluginDataSnapshots(db, pluginId)).flatMap((record) =>
        record.kind === "captured" ? record.tables.map((table) => table.name) : []
      )
    )
    const unreachable = new Set(
      Object.entries(ledger.retiredTables)
        .filter(
          ([name, since]) => since < (ledger.appliedMigrationVersion ?? 0) && !recoverable.has(name)
        )
        .map(([name]) => name)
    )
    if (unreachable.size === 0) return
    const without = <T>(record: Record<string, T> | undefined) =>
      Object.fromEntries(Object.entries(record ?? {}).filter(([name]) => !unreachable.has(name)))
    const next = await bumpPluginDbStores(
      mainDb.name,
      pluginId,
      db,
      without(knownSchemas.get(dbName)?.tableSchemas)
    )
    const metaTable = next.table<PluginLocalMetaRow, string>("pluginDexieMeta")
    const tableNames = ledger.tableNames.filter((name) => !unreachable.has(name))
    await next.transaction("rw", metaTable, async () => {
      const current = await metaTable.get(pluginId)
      if (!current) return
      await metaTable.put({
        ...current,
        tableNames,
        tableSchemas: without(current.tableSchemas),
        retiredTables: without(current.retiredTables),
        dexieVersion: next.verno,
      })
    })
    await upsertDirectoryRow(mainDb, pluginId, dbName, tableNames, next.verno)
  })
}

/**
 * Ensure extra stores (e.g., dropped tables resurrected during ADR-0258 snapshot
 * restore) exist inside the plugin's own DB without touching `CogniaDB`.
 */
export async function ensureExtraStoresInPluginDb(
  mainDatabaseName: string,
  pluginId: string,
  extraSchemas: Record<string, string>
): Promise<Dexie> {
  const dbName = pluginDatabaseName(mainDatabaseName, pluginId)
  const db = await openExistingPluginDb(mainDatabaseName, pluginId)
  if (!db) {
    return openPluginDexieInstance(mainDatabaseName, pluginId, 1, extraSchemas)
  }
  const existing = knownSchemas.get(dbName)?.tableSchemas ?? {}
  const declared = new Set(db.tables.map((t) => t.name))
  const missing = Object.entries(extraSchemas).filter(([name]) => !declared.has(name))
  if (missing.length === 0) return db
  const merged = { ...existing, ...extraSchemas }
  return bumpPluginDbStores(mainDatabaseName, pluginId, db, merged)
}

/** Close, evict, and permanently delete one plugin's sibling IndexedDB. */
export async function deleteDedicatedPluginDb(
  mainDatabaseName: string,
  pluginId: string
): Promise<void> {
  const dbName = pluginDatabaseName(mainDatabaseName, pluginId)
  await runPluginDbExclusive(dbName, async () => {
    closeAndEvictPluginDb(dbName, true)
    await Dexie.delete(dbName)
  })
}

async function readMainMeta(
  mainDb: Dexie,
  pluginId: string
): Promise<PluginLocalMetaRow | undefined> {
  if (!mainDb.isOpen()) await mainDb.open()
  if (!mainDb.tables.some((t) => t.name === "pluginDexieMeta")) return undefined
  return (await mainDb.table("pluginDexieMeta").get(pluginId)) as PluginLocalMetaRow | undefined
}

/**
 * The database that holds `pluginId`'s data now, and the ledger that describes
 * it. The dedicated DB existing is not enough: a restore or a cutover that was
 * interrupted leaves one behind without a ledger, or with one still
 * `in_progress`, and until the move commits the legacy stores in `mainDb` are
 * the plugin's data.
 */
export async function resolvePluginDataDb(
  mainDb: Dexie,
  pluginId: string
): Promise<{ db: Dexie; meta: PluginLocalMetaRow | undefined }> {
  const dedicated = await openExistingPluginDb(mainDb.name, pluginId)
  const local = dedicated
    ? await dedicated.table<PluginLocalMetaRow, string>("pluginDexieMeta").get(pluginId)
    : undefined
  if (dedicated && local && local.cutoverState !== "in_progress") {
    return { db: dedicated, meta: local }
  }
  const legacy = await readMainMeta(mainDb, pluginId)
  return legacy ? { db: mainDb, meta: legacy } : { db: dedicated ?? mainDb, meta: local }
}

/** Read the ledger of the database that holds the plugin's data ({@link resolvePluginDataDb}). */
export async function readAuthoritativePluginMeta(
  mainDb: Dexie,
  pluginId: string
): Promise<PluginLocalMetaRow | undefined> {
  return (await resolvePluginDataDb(mainDb, pluginId)).meta
}

/** List every plugin DB currently cached/open for `mainDatabaseName` (for telemetry/cleanup). */
export function getCachedPluginDbNamesForMain(mainDatabaseName: string): string[] {
  return [...cachedDbs.keys()].filter((name) => isPluginDatabaseOf(name, mainDatabaseName))
}

/** Resolve the currently active main `CogniaDB` handle. */
export function activeMainDb(): Dexie {
  return getDb() as unknown as Dexie
}
