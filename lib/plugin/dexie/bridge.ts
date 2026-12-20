/**
 * dexie-bridge — dynamic schema management for plugin-declared Dexie tables.
 *
 * Plugins declare tables in their manifest.dexie block. This module translates
 * those declarations into live Dexie schema bumps against the shared CogniaDB
 * instance at plugin enable/disable time.
 *
 * Key design decisions:
 *  - Table names are namespaced as `<pluginId>:<tableName>` to prevent
 *    collisions across plugins and with core CogniaDB tables.
 *  - On apply: db is closed → version(N+1).stores(patch) → db.open().
 *  - On remove: tables are nulled out (Dexie's mechanism for dropping a store)
 *    in the same close→bump→reopen cycle.
 *  - pluginDexieMeta is the source of truth for which tables are registered.
 */

import Dexie from "dexie"
import type { PluginManifestDexieBlock } from "@cognia/plugin-contract/types/plugin/index"
import { createMutex } from "@cognia/primitives"
import { toNamespacedTableName, MAX_TABLES_PER_PLUGIN } from "./namespace"
import {
  getPluginDexieMeta,
  getAllPluginDexiaMeta,
  putPluginDexiaMeta,
  deletePluginDexiaMeta,
  baselinePluginMigrationVersion,
  type PluginDexieMeta,
} from "./meta"
import { deletePluginDataSnapshots } from "./data-snapshots"
import {
  deletePluginDataSnapshotRecords,
  listPluginDataSnapshots,
  pluginDataSnapshotStores,
} from "@/lib/db/plugin-data-snapshots"

export type RetentionMode = "keep" | "purge"
type DexieSource = Dexie | (() => Dexie)

/**
 * A single process-wide lock serializing every schema mutation. The schema
 * bump is a read-modify-write on the shared Dexie instance (`nextSchemaVersion
 * → close → version().stores() → open()`); two plugins enabling concurrently
 * would otherwise read the same version, race close/open, and silently clobber
 * one schema patch. The lock keeps loads + activate() parallel while making
 * only this critical section mutually exclusive. Reuses `createMutex`.
 */
const schemaMutex = createMutex()

const SCHEMA_LOCK_PREFIX = "cognia-plugin-schema:"

interface SchemaLockManager {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

/**
 * Serialize schema mutations both inside this realm and across same-origin
 * tabs/Tauri webviews. A module mutex alone is realm-local, so two windows can
 * otherwise perform competing version upgrades against the same IndexedDB.
 */
function runSchemaMutationExclusive<T>(dbName: string, operation: () => Promise<T>): Promise<T> {
  return schemaMutex.runExclusive(() => {
    const locks = (globalThis as { navigator?: { locks?: SchemaLockManager } }).navigator?.locks
    if (!locks?.request) return operation()
    return locks.request(`${SCHEMA_LOCK_PREFIX}${dbName}`, operation)
  })
}

function resolveDb(source: DexieSource): Dexie {
  return typeof source === "function" ? source() : source
}

/**
 * The next Dexie version to declare for a schema bump, derived from the TRUE
 * persisted native IndexedDB version rather than `db.verno`.
 *
 * `db.verno` reflects only the versions THIS Dexie instance has been told about
 * in code — on a fresh process that is just the static core ceiling declared by
 * `new CogniaDB(...)` (e.g. 104). But plugin-table bumps advance the *physical*
 * IndexedDB native version above that ceiling and persist across reloads (and a
 * "keep"-mode disable leaves the physical store — and the elevated native
 * version — in place). Declaring `db.verno + 1` can
 * therefore land on, or below, a version the physical DB already passed. Dexie
 * then sees the code schema as a superset of the stored schema at an equal-or-
 * lower version number, logs
 *   "Dexie SchemaDiff: Schema was extended without increasing the number passed
 *    to db.version(). Dexie will add missing parts and increment native version
 *    number to workaround this."
 * and silently force-upgrades with a rogue native bump — which then collides
 * with any other open connection ("Upgrade '…' blocked by other connection
 * holding version N").
 *
 * `db.backendDB().version` (available once the db is open) is the ground truth:
 * the native IDB version, which Dexie stores as `verno * 10`. Taking the max of
 * that and `db.verno` guarantees the next declared version strictly exceeds
 * everything already persisted, so every bump is a clean, explicit upgrade with
 * no SchemaDiff auto-bump. Opening the db first is a no-op when it is already
 * open and has no side effect on a brand-new db (native version == verno * 10).
 */
async function nextSchemaVersion(db: Dexie): Promise<number> {
  if (!db.isOpen()) await db.open()
  const nativeVerno = Math.round(db.backendDB().version / 10)
  return Math.max(db.verno, nativeVerno) + 1
}

async function schemaFingerprint(dexieBlock: PluginManifestDexieBlock): Promise<string> {
  const schemas = dexieBlock.tables
    .map(({ name, schema }) => [name, schema] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(schemas))
  )
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * Apply a plugin's declared Dexie tables to the shared CogniaDB instance.
 *
 * Safe to call multiple times for the same plugin (idempotent when the table
 * set hasn't changed). Throws if the plugin has already registered tables and
 * the table list has changed — the caller should call removePluginTables first
 * and then re-apply.
 */
export async function applyPluginTables(
  dbSource: DexieSource,
  pluginId: string,
  dexieBlock: PluginManifestDexieBlock,
  currentVersion?: number
): Promise<void> {
  if (dexieBlock.tables.length > MAX_TABLES_PER_PLUGIN) {
    throw new Error(
      `Plugin "${pluginId}" declares ${dexieBlock.tables.length} tables, exceeding the maximum of ${MAX_TABLES_PER_PLUGIN}`
    )
  }

  // Whole body under the lock so the meta read → schema bump → meta write is
  // atomic against any other concurrent apply/remove (check-then-act safety).
  const dbName = resolveDb(dbSource).name
  await runSchemaMutationExclusive(dbName, async () => {
    // A foreign upgrade request can close and replace the cached CogniaDB while
    // this call waits for the Web Lock. Resolve it only after lock acquisition
    // so the schema is applied to the instance plugin activation will consume.
    const db = resolveDb(dbSource)
    const existing = await getPluginDexieMeta(pluginId)
    const fingerprint = await schemaFingerprint(dexieBlock)
    const namespacedNames = dexieBlock.tables.map((t) => toNamespacedTableName(pluginId, t.name))

    if (existing) {
      const existingSet = new Set(existing.tableNames)
      // The inventory also owns retired stores until explicit purge.
      const allRegistered = namespacedNames.every((name) => existingSet.has(name))
      if (allRegistered && existing.schemaFingerprint === fingerprint) {
        // Defense in depth: the meta says these tables are registered, but the
        // live schema can drift away from it. `new CogniaDB(...)` re-declares
        // only the static core schema, so on a fresh process the namespaced
        // stores are absent from `db.tables` even though the meta row persists
        // (an aborted upgrade or partial purge desyncs the same way). If every
        // declared store is actually present the early-return is safe;
        // otherwise fall through and re-bump so the missing stores are
        // re-declared instead of letting the plugin's activate() throw
        // "Table <id>:<name> does not exist".
        const liveTables = new Set(db.tables.map((t) => t.name))
        if (namespacedNames.every((n) => liveTables.has(n))) return // already applied
      }
    }

    const patch: Record<string, string> = {}
    for (const t of dexieBlock.tables) {
      const nsName = toNamespacedTableName(pluginId, t.name)
      patch[nsName] = t.schema
    }

    const nextVersion = await nextSchemaVersion(db)
    db.close()
    db.version(nextVersion).stores(patch)
    await db.open()

    await putPluginDexiaMeta({
      ...existing,
      ...(!existing && currentVersion !== undefined
        ? { appliedMigrationVersion: currentVersion }
        : {}),
      pluginId,
      tableNames: [...new Set([...(existing?.tableNames ?? []), ...namespacedNames])],
      schemaFingerprint: fingerprint,
      dexieVersion: nextVersion,
      appliedAt: Date.now(),
    })
  })
}

/**
 * Re-declare persisted plugin tables into the live Dexie schema at launch.
 *
 * `new CogniaDB(...)` declares only the static core schema; plugin tables live
 * at dynamically-bumped versions above that ceiling and are NOT re-declared by
 * the constructor. So on every fresh process the namespaced stores are missing
 * from `db.tables` even though they physically exist in IndexedDB and
 * `pluginDexieMeta` still records them. Left unhandled, the idempotent
 * early-return in `applyPluginTables` then wrongly skips the bump and the
 * plugin's `activate()` throws "Table <id>:<name> does not exist".
 *
 * This reads every `pluginDexieMeta` row, resolves each plugin's schema strings
 * from the supplied manifest map (the authoritative source — meta stores only
 * table names, not index definitions), and re-applies every still-missing table
 * in ONE close→version(nextSchemaVersion).stores(patch)→open pass. Plugins absent from
 * the map (uninstalled, but with a lingering meta row) are skipped — their
 * stores are left untouched for `removePluginTables` to reclaim.
 *
 * Must run before plugin activation (restorePluginStates / the "startup"
 * activation event) so `ctx.dexie` is ready when activate() runs.
 *
 * @returns the namespaced table names that were re-declared (empty if none).
 */
export async function restorePluginTables(
  dbSource: DexieSource,
  manifestDexie: Map<string, PluginManifestDexieBlock>,
  options: {
    /** Installed plugin majors, captured before any package replacement. */
    installedVersions?: ReadonlyMap<string, number>
    registerMissing?: boolean
    requiredStoreNames?: readonly string[]
    /** Core stores explicitly retired by this build's static schema. */
    retiredStoreNames?: readonly string[]
    recreateDatabase?: () => Dexie
    /**
     * Floor for the version this consolidated declaration lands on.
     *
     * Runtime registration bumps ONCE PER PLUGIN (`applyPluginTables`), so a
     * host that enabled two table-owning plugins ends the session at
     * `CURRENT_SCHEMA_VERSION + 2`. This function re-declares every one of
     * those tables in a SINGLE patch, so it lands on `+1`, a lower number
     * describing the identical store set. On a real IndexedDB that difference
     * is invisible, because `nativeVerno` carries the previous session's
     * number forward. On the headless Node backend it is not: fake-indexeddb starts
     * empty on every boot, `nativeVerno` is 0, and the restored database ends
     * up one version BELOW the snapshot that this very process wrote, which
     * `restoreTableStore` refuses as incompatible, moving the manifest aside
     * and silently rebooting the brain on an empty database.
     *
     * Callers that know the version the persisted data was written at pass it
     * here so the consolidated declaration lands no lower.
     */
    minimumVersion?: number
  } = {}
): Promise<string[]> {
  // Serialized against applyPluginTables/removePluginTables via the shared lock
  // so the launch-time consolidated bump can't race a concurrent enable.
  const dbName = resolveDb(dbSource).name
  return runSchemaMutationExclusive(dbName, async () => {
    const db = resolveDb(dbSource)
    const metas = await getAllPluginDexiaMeta()
    if (
      metas.length === 0 &&
      !options.registerMissing &&
      !options.requiredStoreNames?.length &&
      !options.retiredStoreNames?.length
    )
      return []
    const metaByPluginId = new Map(metas.map((meta) => [meta.pluginId, meta]))

    // `db.tables` is Dexie's CODE-declared schema — on a fresh process it holds
    // only the static core, never the plugin stores, even though those stores
    // still exist physically in IndexedDB. `objectStoreNames` is the physical
    // ground truth: a store listed here already exists and only needs Dexie to
    // be TOLD about it (an adopt), not a native-version upgrade to create it.
    if (!db.isOpen()) await db.open()
    const liveTables = new Set(db.tables.map((t) => t.name))
    const physicalStores = new Set(Array.from(db.backendDB().objectStoreNames))
    const retired = new Set(options.retiredStoreNames?.filter((name) => physicalStores.has(name)))
    const patch: Record<string, string> = {}
    // Physical additions and explicit removals both require a version upgrade.
    // This includes static core stores, not only the plugin patch below. Plugin
    // mutations can advance the physical database beyond a later build's core
    // migration number; that build then exposes the new core table in
    // `db.tables` even though IndexedDB skipped its lower-numbered migration.
    // Re-declaring plugin stores at the existing native version in that state
    // triggers Dexie's implicit SchemaDiff bump, which can wedge WKWebView.
    // Force one explicit next-version upgrade so both core and plugin schemas
    // are materialized atomically. Unchanged stores are still adopted in
    // place, avoiding one version of drift per normal boot.
    let requiresUpgrade =
      retired.size > 0 ||
      [...liveTables, ...(options.requiredStoreNames ?? [])].some(
        (name) => !physicalStores.has(name)
      )

    const candidates = options.registerMissing
      ? manifestDexie.entries()
      : metas
          .map((meta) => [meta.pluginId, manifestDexie.get(meta.pluginId)] as const)
          .filter(
            (entry): entry is readonly [string, PluginManifestDexieBlock] => entry[1] !== undefined
          )
    const registrations: Array<import("./meta").PluginDexieMeta> = []

    for (const [pluginId, dexieBlock] of candidates) {
      if (!dexieBlock) continue // plugin gone; leave its meta for removePluginTables
      if (dexieBlock.tables.length > MAX_TABLES_PER_PLUGIN) {
        throw new Error(
          `Plugin "${pluginId}" declares ${dexieBlock.tables.length} tables, exceeding the maximum of ${MAX_TABLES_PER_PLUGIN}`
        )
      }
      const tableNames = dexieBlock.tables.map((table) =>
        toNamespacedTableName(pluginId, table.name)
      )
      const existingMeta = metaByPluginId.get(pluginId)
      const installedVersion = options.installedVersions?.get(pluginId)
      const appliedMigrationVersion =
        installedVersion === undefined
          ? existingMeta?.appliedMigrationVersion
          : existingMeta
            ? await baselinePluginMigrationVersion(db, pluginId, installedVersion)
            : installedVersion
      const fingerprint = await schemaFingerprint(dexieBlock)
      const schemaChanged = existingMeta?.schemaFingerprint !== fingerprint
      const existingNames = new Set(existingMeta?.tableNames ?? [])
      if (schemaChanged || tableNames.some((name) => !existingNames.has(name))) {
        registrations.push({
          ...existingMeta,
          ...(appliedMigrationVersion !== undefined ? { appliedMigrationVersion } : {}),
          pluginId,
          tableNames: [...new Set([...existingNames, ...tableNames])],
          schemaFingerprint: fingerprint,
          dexieVersion: db.verno,
          appliedAt: Date.now(),
        })
      }
      for (const t of dexieBlock.tables) {
        const nsName = toNamespacedTableName(pluginId, t.name)
        if (liveTables.has(nsName) && !schemaChanged) continue
        patch[nsName] = t.schema
        if (!physicalStores.has(nsName)) requiresUpgrade = true
      }
      // A changed declaration needs a real upgrade: adopting at the existing
      // version lets Dexie's SchemaDiff add indexes, but never remove them.
      if (existingMeta && schemaChanged) requiresUpgrade = true
    }

    const restored = Object.keys(patch)
    // A skipped core store still requires an explicit bump when no plugin
    // contributes a patch (for example after all table-owning plugins were removed).
    if (restored.length === 0 && !requiresUpgrade) {
      for (const registration of registrations) {
        await putPluginDexiaMeta({
          ...registration,
          dexieVersion: db.verno,
          appliedAt: Date.now(),
        })
      }
      return []
    }

    // Adopt-in-place when nothing must be created: declare at the max of the
    // code ceiling and the persisted native version WITHOUT the +1, so Dexie
    // records the existing stores in its schema snapshot but runs no upgrade
    // transaction. A genuinely-missing store still forces a clean explicit bump.
    const nativeVerno = Math.round(db.backendDB().version / 10)
    const targetVersion = Math.max(
      requiresUpgrade ? await nextSchemaVersion(db) : Math.max(db.verno, nativeVerno),
      options.minimumVersion ?? 0
    )
    // Dexie's upgrade removes every store omitted from its declaration. A
    // schema-less read recovers the exact key/index specs of physical stores
    // we must keep, even if their plugin isn't installed on this boot.
    const retained: Record<string, string> = {}
    if (retired.size) {
      const known = new Set([
        ...liveTables,
        ...(options.requiredStoreNames ?? []),
        ...restored,
        ...retired,
        "$meta",
      ])
      const unknown = [...physicalStores].filter((name) => !known.has(name))
      if (unknown.length) {
        const physical = new Dexie(db.name)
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
    }
    db.close()
    // Boot-time repairs use a fresh, unopened CogniaDB. Declaring the complete
    // repaired schema before that instance's first open avoids WKWebView's
    // close→version→reopen stall on an instance that already observed the old
    // physical schema. Runtime plugin mutations retain the existing instance.
    const targetDb = options.recreateDatabase?.() ?? db
    if (targetDb.name !== db.name) {
      throw new Error(`Schema repair database changed (${db.name} → ${targetDb.name})`)
    }
    if (Object.keys(retained).length) targetDb.version(targetDb.verno).stores(retained)
    targetDb
      .version(targetVersion)
      .stores({ ...patch, ...Object.fromEntries([...retired].map((name) => [name, null])) })
    await targetDb.open()
    for (const registration of registrations) {
      await putPluginDexiaMeta({
        ...registration,
        dexieVersion: targetVersion,
        appliedAt: Date.now(),
      })
    }
    return restored
  })
}

/**
 * Remove a plugin's tables from the shared CogniaDB instance.
 *
 * When retentionMode is "keep" (default), the stores are kept in the schema
 * but no data is deleted — the plugin can be re-enabled and resume from its
 * last state. When "purge", the stores are nulled out (Dexie's mechanism for
 * dropping a store) which permanently deletes the data.
 */
export async function removePluginTables(
  dbSource: DexieSource,
  pluginId: string,
  retentionMode: RetentionMode = "keep"
): Promise<void> {
  // Serialized against applyPluginTables/removePluginTables via the shared lock.
  const dbName = resolveDb(dbSource).name
  await runSchemaMutationExclusive(dbName, async () => {
    const db = resolveDb(dbSource)
    const meta = await getPluginDexieMeta(pluginId)
    if (!meta) return // nothing registered, no-op

    if (retentionMode === "purge") {
      const patch: Record<string, null> = {}
      for (const name of meta.tableNames) {
        patch[name] = null
      }
      const nextVersion = await nextSchemaVersion(db)
      db.close()
      db.version(nextVersion).stores(patch)
      await db.open()
    }

    // Retained data must retain its schema fingerprint and migration baseline
    // too, so reinstalling a newer package runs the pending transformations.
    // Its snapshots stay with it; purged data takes them along.
    if (retentionMode === "purge") {
      await deletePluginDataSnapshots(db, pluginId)
      await deletePluginDexiaMeta(pluginId)
    }
  })
}

/**
 * Erase every row in a plugin's tables while keeping the plugin, its tables
 * and their schema in place.
 *
 * This is the "Delete plugin data" action. It used to call
 * `uninstallPlugin(id, { purgeData: true })`, which uninstalled the plugin
 * outright (runtime, files, permissions, secrets) behind a dialog that
 * promised "the plugin itself will not be uninstalled". Clearing the stores
 * instead keeps that promise: no schema bump, and the plugin resumes against
 * empty tables. Its migration floor is reset because there is no longer any
 * migrated data requiring a newer package. Dropping the stores is what
 * `removePluginTables(..., "purge")` on the uninstall path does.
 *
 * Runs under the schema lock so a concurrent purge-mode removal cannot drop a
 * store between reading the meta and clearing it.
 *
 * A store can be physically present but absent from the live Dexie schema
 * (a plugin that is gone left its meta row behind, so the boot-time restore
 * never re-declared it). Dexie cannot address an undeclared store, so those
 * are cleared through the native IndexedDB handle.
 *
 * @returns the namespaced table names that were cleared (empty when the plugin
 * has no registered tables or none of them exist any more).
 */
export async function clearPluginTables(
  dbSource: DexieSource,
  pluginId: string
): Promise<string[]> {
  // Sync and other Host-derived data can exist without any plugin-owned tables.
  const { purgeDerivedData } = await import("@/lib/external-services/derived-data-registry")
  const report = await purgeDerivedData({ kind: "plugin-data", pluginId })
  if (report.failed.length) throw new Error("Plugin derived data purge failed")
  const dbName = resolveDb(dbSource).name
  return runSchemaMutationExclusive(dbName, async () => {
    const db = resolveDb(dbSource)
    const meta = await getPluginDexieMeta(pluginId)
    if (!meta) return []
    if (!db.isOpen()) await db.open()

    const declared = new Set(db.tables.map((table) => table.name))
    const physical = new Set(Array.from(db.backendDB().objectStoreNames))
    const live = meta.tableNames.filter((name) => declared.has(name))
    const undeclared = meta.tableNames.filter((name) => !declared.has(name) && physical.has(name))

    if (undeclared.length > 0) {
      await clearNativeStores(db.backendDB(), undeclared)
    }
    const metaTable = db.table("pluginDexieMeta")
    const { snapshots, chunks } = pluginDataSnapshotStores(db)
    await db.transaction(
      "rw",
      [metaTable, snapshots, chunks, ...live.map((name) => db.table(name))],
      async () => {
        await Promise.all(live.map((name) => db.table(name).clear()))
        await metaTable.update(pluginId, { appliedMigrationVersion: 0 })
        // Erased means erased: a snapshot would bring the rows back.
        const records = await listPluginDataSnapshots(db, pluginId)
        await deletePluginDataSnapshotRecords(
          db,
          records.map((record) => record.id)
        )
      }
    )
    return [...live, ...undeclared]
  })
}

/**
 * Put a plugin's rows back as a captured snapshot holds them (ADR-0258).
 *
 * In one transaction: every store the snapshot covers is emptied and refilled
 * from it, stores the plugin registered after the snapshot was taken are
 * emptied (they did not exist then), the migration ledger goes back to the
 * snapshot's data version, and the snapshot is deleted along with every newer
 * one, which describe data that no longer exists. Either all of it commits or
 * none of it does.
 *
 * A store the snapshot covers but the live schema no longer declares (a later
 * version stopped declaring it, and the app restarted since) is declared again
 * first, from the schema the snapshot recorded.
 *
 * Runs under the schema lock so a concurrent purge cannot drop a store
 * between the declaration and the write.
 */
export async function restorePluginDataSnapshot(
  dbSource: DexieSource,
  pluginId: string,
  snapshotId: string
): Promise<{ dataVersion: number; rows: number }> {
  const dbName = resolveDb(dbSource).name
  return runSchemaMutationExclusive(dbName, async () => {
    const db = resolveDb(dbSource)
    if (!db.isOpen()) await db.open()
    const record = await pluginDataSnapshotStores(db).snapshots.get(snapshotId)
    if (!record || record.pluginId !== pluginId || record.kind !== "captured") {
      throw new Error(`Plugin "${pluginId}" has no data snapshot ${snapshotId} to restore`)
    }

    const declared = new Set(db.tables.map((table) => table.name))
    const undeclared = record.tables.filter((table) => !declared.has(table.name))
    if (undeclared.length > 0) {
      const patch = Object.fromEntries(undeclared.map((table) => [table.name, table.schema]))
      const nextVersion = await nextSchemaVersion(db)
      db.close()
      db.version(nextVersion).stores(patch)
      await db.open()
    }

    const metaTable = db.table<PluginDexieMeta, string>("pluginDexieMeta")
    const { snapshots, chunks } = pluginDataSnapshotStores(db)
    const meta = await metaTable.get(pluginId)
    if (!meta) throw new Error(`Plugin "${pluginId}" has no Dexie registration`)
    const captured = new Set(record.tables.map((table) => table.name))
    const live = new Set(db.tables.map((table) => table.name))
    const later = meta.tableNames.filter((name) => !captured.has(name) && live.has(name))

    await db.transaction(
      "rw",
      [
        metaTable,
        snapshots,
        chunks,
        ...record.tables.map((table) => db.table(table.name)),
        ...later.map((name) => db.table(name)),
      ],
      async () => {
        for (const table of record.tables) {
          const store = db.table(table.name)
          await store.clear()
          for (let chunk = 0; chunk < table.chunks; chunk += 1) {
            const part = await chunks.get([record.id, table.name, chunk])
            if (!part) {
              throw new Error(
                `Data snapshot ${record.id} of "${pluginId}" is missing chunk ${chunk} of ${table.name}`
              )
            }
            if (table.outboundKeys) {
              await store.bulkPut(part.values, part.keys as never)
            } else {
              await store.bulkPut(part.values)
            }
          }
        }
        for (const name of later) await db.table(name).clear()
        const records = await listPluginDataSnapshots(db, pluginId)
        await deletePluginDataSnapshotRecords(
          db,
          records.filter((other) => other.createdAt >= record.createdAt).map((other) => other.id)
        )
        await metaTable.put({
          ...meta,
          // Keep every store the plugin ever registered, so a purge still drops it.
          tableNames: [...new Set([...meta.tableNames, ...captured])],
          appliedMigrationVersion: record.dataVersion,
        })
      }
    )
    return { dataVersion: record.dataVersion, rows: record.rows }
  })
}

function clearNativeStores(idb: IDBDatabase, names: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction([...names], "readwrite")
    for (const name of names) tx.objectStore(name).clear()
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error(`Clearing ${names.join(", ")} failed`))
    tx.onabort = () => reject(tx.error ?? new Error(`Clearing ${names.join(", ")} was aborted`))
  })
}
