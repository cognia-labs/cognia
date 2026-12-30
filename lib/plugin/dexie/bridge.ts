/**
 * dexie-bridge — isolated per-(mainDb, pluginId) schema & lifecycle operations
 * for plugin-declared Dexie tables.
 *
 * Plugins declare tables in `manifest.dexie.tables`. Each plugin owns a
 * dedicated sibling IndexedDB (`<mainDb>-plugin-<slug>-<hash16>-v1`) managed by
 * `plugin-db-manager.ts`:
 *  - `applyPluginTables`: creates/updates ONLY the plugin's sibling DB (never
 *    closes or bumps `CogniaDB`) and runs zero-reopen lazy cutover from any
 *    pre-isolation legacy `<pluginId>:*` stores in `CogniaDB`.
 *  - `removePluginTables("purge")`: clears any legacy residue and deletes the
 *    plugin's sibling DB via `Dexie.delete` (zero `CogniaDB` schema bump).
 *  - `clearPluginTables` & `restorePluginDataSnapshot`: execute atomically
 *    inside the plugin's dedicated DB (ADR-0258).
 *  - `restorePluginTables`: retained solely for legacy CLI table-store /
 *    `sqlite-v5` snapshot imports (`cli/src/db/bootstrap.ts`).
 */

import Dexie from "dexie"
import type { PluginManifestDexieBlock } from "@cognia/plugin-contract/types/plugin/index"
import { createMutex } from "@cognia/primitives"
import { toNamespacedTableName, MAX_TABLES_PER_PLUGIN } from "./namespace"
import {
  getAllPluginDexiaMeta,
  putPluginDexiaMeta,
  deletePluginDexiaMeta,
  baselinePluginMigrationVersion,
  type PluginDexieMeta,
} from "./meta"
import {
  deletePluginDataSnapshotRecords,
  listPluginDataSnapshots,
  pluginDataSnapshotStores,
} from "@/lib/db/plugin-data-snapshots"
import { DatabaseScopeChangedError } from "@/lib/db/schema"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import {
  assertPluginDataSnapshotComplete,
  assertSnapshotRowCount,
  copyPluginDataSnapshots,
  requireSnapshotChunk,
} from "./data-snapshots"
import { clearLegacyPluginDataInMainDb } from "./legacy-cutover"
import {
  computePluginSchemaFingerprint,
  deleteDedicatedPluginDb,
  ensureExtraStoresInPluginDb,
  ensurePluginDbSchema,
  openExistingPluginDb,
  resolvePluginDataDb,
  runPluginDbExclusive,
  settlePluginDbSchema,
  type PluginLocalMetaRow,
} from "./plugin-db-manager"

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

/**
 * Apply a plugin's declared Dexie tables into its isolated per-`(mainDb, pluginId)`
 * `PluginDexieDB` (`<mainDb>-plugin-<slug>-<hash16>-v1`).
 *
 * Never closes or version-bumps the shared `CogniaDB`. Safe to call multiple
 * times (idempotent when the schema fingerprint has not changed).
 */
export async function applyPluginTables(
  dbSource: DexieSource,
  pluginId: string,
  dexieBlock: PluginManifestDexieBlock,
  currentVersion?: number
): Promise<void> {
  const mainDb = resolveDb(dbSource)
  await ensurePluginDbSchema(mainDb, pluginId, dexieBlock, {
    ...(currentVersion !== undefined ? { currentVersion } : {}),
  })
}

/**
 * Finish {@link applyPluginTables} after the plugin's data migrations have
 * committed: enforce the unique indexes the new version adds, and drop the
 * tables no rollback can reach any more.
 */
export async function settlePluginTables(
  dbSource: DexieSource,
  pluginId: string,
  dexieBlock: PluginManifestDexieBlock,
  currentVersion: number
): Promise<void> {
  await settlePluginDbSchema(resolveDb(dbSource), pluginId, dexieBlock, { currentVersion })
}

/**
 * Legacy CLI table-store / `sqlite-v5` snapshot import schema re-declaration.
 *
 * Runtime application boots and plugin lifecycles now use isolated per-plugin
 * sibling DBs (`plugin-db-manager.ts`); this helper remains solely for
 * `cli/src/db/bootstrap.ts` when restoring pre-isolation snapshots into a
 * single Dexie instance.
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
    if (!db.isOpen()) await db.open()
    const metas = db.tables.some((t) => t.name === "pluginDexieMeta")
      ? await db.table<PluginDexieMeta, string>("pluginDexieMeta").toArray()
      : await getAllPluginDexiaMeta()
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
      const fingerprint = await computePluginSchemaFingerprint(dexieBlock)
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
 * Remove a plugin's dedicated Dexie database on uninstall.
 *
 * When `retentionMode` is `"keep"` (default), the dedicated `PluginDexieDB`
 * and discovery directory row are kept intact so reinstalling resumes seamlessly.
 * When `"purge"`, any untouched legacy `<pluginId>:*` rows and snapshots in
 * `CogniaDB` are cleared (zero `CogniaDB` close/bump), the plugin's dedicated
 * IndexedDB is deleted via `Dexie.delete`, and its directory row is removed.
 */
export async function removePluginTables(
  dbSource: DexieSource,
  pluginId: string,
  retentionMode: RetentionMode = "keep"
): Promise<void> {
  if (retentionMode !== "purge") return

  const mainDb = resolveDb(dbSource)
  if (!mainDb.isOpen()) await mainDb.open()

  // Clear untouched pre-cutover legacy stores & snapshots in mainDb so
  // reinstalling later can never resurrect deleted data.
  await clearLegacyPluginDataInMainDb(mainDb, pluginId)
  await deleteDedicatedPluginDb(mainDb.name, pluginId)

  if (mainDb.tables.some((t) => t.name === "pluginDexieMeta")) {
    await mainDb.table("pluginDexieMeta").delete(pluginId)
  } else {
    await deletePluginDexiaMeta(pluginId)
  }
}

/**
 * Erase every row in a plugin's tables while keeping the plugin, its tables,
 * and their schema in place ("Delete plugin data" action).
 *
 * Runs atomically inside the plugin's dedicated `PluginDexieDB` (never closing
 * or bumping `CogniaDB`) and also clears any untouched legacy stores/snapshots
 * in `CogniaDB` so pre-cutover disabled plugins cannot resurrect deleted rows.
 */
export async function clearPluginTables(
  dbSource: DexieSource,
  pluginId: string
): Promise<string[]> {
  // The database the caller confirmed. The purge below can take long enough for
  // another account or runtime target to become active meanwhile.
  const confirmedName = resolveDb(dbSource).name
  // Sync and other Host-derived data can exist without any plugin-owned tables.
  const { purgeDerivedData } = await import("@/lib/external-services/derived-data-registry")
  const confirmedDb = () => {
    const db = resolveDb(dbSource)
    if (db.name !== confirmedName) throw new DatabaseScopeChangedError(confirmedName, db.name)
    return db
  }
  const pluginDbName = pluginDatabaseName(confirmedName, pluginId)
  return runPluginDbExclusive(pluginDbName, async () => {
    confirmedDb()
    const report = await purgeDerivedData({ kind: "plugin-data", pluginId })
    const mainDb = confirmedDb()
    if (report.failed.length) throw new Error("Plugin derived data purge failed")

    const cleared = new Set<string>()
    const dedicated = await openExistingPluginDb(mainDb.name, pluginId)

    if (dedicated) {
      const metaTable = dedicated.table<PluginLocalMetaRow, string>("pluginDexieMeta")
      const meta = await metaTable.get(pluginId)
      const declared = new Set(dedicated.tables.map((t) => t.name))
      const pluginPrefix = `${pluginId}:`
      const live = [
        ...new Set([
          ...(meta?.tableNames ?? []).filter((name) => declared.has(name)),
          ...dedicated.tables.map((t) => t.name).filter((name) => name.startsWith(pluginPrefix)),
        ]),
      ]
      const { snapshots, chunks } = pluginDataSnapshotStores(dedicated)
      await dedicated.transaction(
        "rw",
        [metaTable, snapshots, chunks, ...live.map((name) => dedicated.table(name))],
        async () => {
          confirmedDb()
          await Promise.all(live.map((name) => dedicated.table(name).clear()))
          if (meta) {
            await metaTable.put({
              ...meta,
              appliedMigrationVersion: 0,
              cutoverState: "completed",
              cutoverCompletedAt: meta.cutoverCompletedAt ?? Date.now(),
            })
          }
          const records = await listPluginDataSnapshots(dedicated, pluginId)
          await deletePluginDataSnapshotRecords(
            dedicated,
            records.map((record) => record.id)
          )
          confirmedDb()
        }
      )
      for (const name of live) cleared.add(name)
    }

    // Clear any untouched pre-cutover legacy stores & snapshots in mainDb
    // without reopening mainDb, preventing resurrection on next activation.
    const legacyCleared = await clearLegacyPluginDataInMainDb(mainDb, pluginId, confirmedDb)
    for (const name of legacyCleared) cleared.add(name)

    if (mainDb.tables.some((t) => t.name === "pluginDexieMeta")) {
      const directory = mainDb.table("pluginDexieMeta")
      await mainDb.transaction("rw", directory, async () => {
        confirmedDb()
        await directory.update(pluginId, { appliedMigrationVersion: 0 })
        confirmedDb()
      })
    }

    return [...cleared]
  })
}

/**
 * Put a plugin's rows back as a captured snapshot holds them (ADR-0258).
 *
 * Commits inside ONE readwrite transaction on the plugin's dedicated
 * `PluginDexieDB`, reading the snapshot from `mainDb` while that still holds
 * the plugin's data. Until it commits, `mainDb` stays the owner, so a restore
 * that failed or was cut short is asked for again. Never closes or bumps
 * `CogniaDB`.
 */
export async function restorePluginDataSnapshot(
  dbSource: DexieSource,
  pluginId: string,
  snapshotId: string
): Promise<{ dataVersion: number; rows: number }> {
  const mainDb = resolveDb(dbSource)
  const pluginDbName = pluginDatabaseName(mainDb.name, pluginId)

  return runPluginDbExclusive(pluginDbName, async () => {
    // Everything that can refuse the restore is checked against the data's
    // current owner first: creating the dedicated DB is already a change.
    const { db: sourceDb, meta } = await resolvePluginDataDb(mainDb, pluginId)
    const record = await assertPluginDataSnapshotComplete(sourceDb, pluginId, snapshotId)
    if (!meta) throw new Error(`Plugin "${pluginId}" has no Dexie registration`)
    const fromLegacyMain = sourceDb === mainDb

    // Always restore into the isolated per-plugin DB — NEVER close or version-bump
    // `CogniaDB` even when restoring a pre-cutover snapshot stored in `mainDb`.
    const requiredSchemas = Object.fromEntries(
      record.tables.map((table) => [table.name, table.schema])
    )
    const db = await ensureExtraStoresInPluginDb(mainDb.name, pluginId, requiredSchemas)
    const metaTable = db.table<PluginLocalMetaRow, string>("pluginDexieMeta")
    const { snapshots, chunks } = pluginDataSnapshotStores(db)
    const existingLocalMeta = await metaTable.get(pluginId)
    if (fromLegacyMain) {
      // The write transaction below covers only the dedicated DB, so the
      // snapshot moves there first, with the older ones a later rollback still
      // needs. `mainDb` keeps its copies and stays the owner until that commits.
      const kept = (await listPluginDataSnapshots(mainDb, pluginId)).filter(
        (other) => other.createdAt <= record.createdAt
      )
      await copyPluginDataSnapshots(mainDb, db, pluginId, kept)
    }

    const captured = new Set(record.tables.map((table) => table.name))
    const live = new Set(db.tables.map((table) => table.name))
    // Only what this database really has: a table the plugin added after the
    // snapshot was never created here when the restore starts from `mainDb`.
    const tableNames = [...live].filter((name) => name.startsWith(`${pluginId}:`))
    const later = tableNames.filter((name) => !captured.has(name))

    const now = Date.now()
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
          let rows = 0
          for (let chunk = 0; chunk < table.chunks; chunk += 1) {
            const part = requireSnapshotChunk(
              record,
              table,
              chunk,
              await chunks.get([record.id, table.name, chunk])
            )
            rows += part.values.length
            if (table.outboundKeys) {
              await store.bulkPut(part.values, part.keys as never)
            } else {
              await store.bulkPut(part.values)
            }
          }
          assertSnapshotRowCount(record, table, rows)
        }
        for (const name of later) await db.table(name).clear()
        const records = await listPluginDataSnapshots(db, pluginId)
        await deletePluginDataSnapshotRecords(
          db,
          records.filter((other) => other.createdAt >= record.createdAt).map((other) => other.id)
        )
        // The rebuilt indexes are the snapshot's, not the newer schema's.
        const { schemaFingerprint: _newer, ...kept } = meta
        await metaTable.put({
          ...kept,
          tableNames,
          retiredTables: Object.fromEntries(
            Object.entries(meta.retiredTables ?? {}).filter(
              ([name, since]) => live.has(name) && since <= record.dataVersion
            )
          ),
          tableSchemas: { ...(existingLocalMeta?.tableSchemas ?? {}), ...requiredSchemas },
          dexieVersion: db.verno,
          appliedMigrationVersion: record.dataVersion,
          appliedAt: now,
          cutoverState: "completed",
          cutoverCompletedAt: existingLocalMeta?.cutoverCompletedAt ?? now,
        })
      }
    )

    // When restoring from a pre-cutover snapshot in mainDb, clear legacy stores
    // & snapshots in mainDb without reopening mainDb so old rows cannot resurface.
    if (fromLegacyMain) {
      await clearLegacyPluginDataInMainDb(mainDb, pluginId)
    }

    if (mainDb.tables.some((t) => t.name === "pluginDexieMeta")) {
      const dir = (await mainDb.table("pluginDexieMeta").get(pluginId)) as
        Record<string, unknown> | undefined
      if (dir) {
        await mainDb.table("pluginDexieMeta").put({
          ...dir,
          pluginId,
          tableNames,
          dexieVersion: db.verno,
          appliedMigrationVersion: record.dataVersion,
          storageBackend: "dedicated-v1",
          dbName: db.name,
          cutoverCompletedAt: existingLocalMeta?.cutoverCompletedAt ?? now,
        })
      }
    }

    return { dataVersion: record.dataVersion, rows: record.rows }
  })
}
