/**
 * Zero-reopen lazy cutover of legacy plugin data from `CogniaDB` into an
 * isolated per-(mainDatabaseName, pluginId) `PluginDexieDB`.
 *
 * Existing installations wrote `<pluginId>:<table>` stores and ADR-0258
 * snapshots inside `CogniaDB`. Reading those legacy stores directly through a
 * readonly native `IDBTransaction` + `decryptStoredRow` (bound to `mainDb.name`)
 * copies every row and snapshot into the dedicated `PluginDexieDB` WITHOUT ever
 * closing or version-bumping `CogniaDB`.
 *
 * Crash-safe & idempotent:
 *  - Legacy `<pluginId>:*` stores in `CogniaDB` remain strictly read-only during
 *    cutover and are retained until Phase 4 post-soak retirement (Q3).
 *  - If a previous attempt aborted with `cutoverState === "in_progress"`, the
 *    next open clears incomplete rows in `PluginDexieDB` and replays cleanly.
 *  - Streams in 200-row batches with a macrotask yield between batches so large
 *    histories (e.g. `cognia-meetings` transcripts) never freeze the UI.
 */

import Dexie from "dexie"
import { getActiveAccountContentCipher } from "@/lib/accounts/content-cipher"
import { decryptStoredRow } from "@/lib/db/encrypted-content-middleware"
import {
  deletePluginDataSnapshotRecords,
  listPluginDataSnapshots,
  type PluginDataSnapshotRecord,
} from "@/lib/db/plugin-data-snapshots"
import { loggers } from "@/lib/plugin/core/logger"
import { copyPluginDataSnapshots } from "./data-snapshots"
import type { PluginLocalMetaRow } from "./plugin-db-manager"

const CUTOVER_BATCH_ROWS = 200

export interface LegacyCutoverResult {
  outcome: "noop" | "migrated"
  tablesCopied: number
  rowsCopied: number
  snapshotsCopied: number
}

export interface LegacyStoreDescriptor {
  name: string
  keyPath: string | string[] | null
  autoIncrement: boolean
  schema: string
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function legacyStoreNamesOf(mainDb: Dexie, pluginId: string): string[] {
  const prefix = `${pluginId}:`
  return Array.from(mainDb.backendDB().objectStoreNames)
    .filter((name) => name.startsWith(prefix))
    .sort()
}

function keyPathToSchemaPrefix(keyPath: string | string[] | null, autoIncrement: boolean): string {
  if (keyPath === null || keyPath === "") return autoIncrement ? "++" : ""
  if (Array.isArray(keyPath)) return `[${keyPath.join("+")}]`
  return autoIncrement ? `++${keyPath}` : `&${keyPath}`
}

function indexKeyPathSpec(index: IDBIndex): string {
  const kp = index.keyPath
  const base = Array.isArray(kp) ? `[${kp.join("+")}]` : kp
  if (index.multiEntry) return `*${base}`
  if (index.unique) return `&${base}`
  return base
}

/** Inspect native object store schemas for legacy `<pluginId>:*` stores without reopening `mainDb`. */
export function inspectLegacyStoresInMainDb(
  mainDb: Dexie,
  pluginId: string
): LegacyStoreDescriptor[] {
  const names = legacyStoreNamesOf(mainDb, pluginId)
  if (names.length === 0) return []
  const tx = mainDb.backendDB().transaction(names, "readonly")
  const descriptors: LegacyStoreDescriptor[] = []
  try {
    for (const name of names) {
      const store = tx.objectStore(name)
      const keyPath = store.keyPath as string | string[] | null
      const autoIncrement = Boolean(store.autoIncrement)
      const parts = [keyPathToSchemaPrefix(keyPath, autoIncrement)]
      for (const indexName of Array.from(store.indexNames)) {
        const idx = store.index(indexName)
        parts.push(indexKeyPathSpec(idx))
      }
      descriptors.push({
        name,
        keyPath,
        autoIncrement,
        schema: parts.join(", "),
      })
    }
  } finally {
    try {
      tx.abort()
    } catch {
      // A readonly tx with no requests may already be inactive.
    }
  }
  return descriptors
}

function countNativeStore(idb: IDBDatabase, storeName: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction([storeName], "readonly")
    const req = tx.objectStore(storeName).count()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error(`Failed counting legacy store ${storeName}`))
  })
}

function readNativeBatch(
  idb: IDBDatabase,
  storeName: string,
  afterKey: IDBValidKey | undefined,
  limit: number
): Promise<Array<{ key: IDBValidKey; value: unknown }>> {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction([storeName], "readonly")
    const store = tx.objectStore(storeName)
    const range = afterKey !== undefined ? IDBKeyRange.lowerBound(afterKey, true) : undefined
    const req = store.openCursor(range)
    const batch: Array<{ key: IDBValidKey; value: unknown }> = []
    req.onsuccess = () => {
      const cursor = req.result
      if (!cursor) {
        resolve(batch)
        return
      }
      batch.push({ key: cursor.primaryKey, value: cursor.value })
      if (batch.length >= limit) {
        resolve(batch)
        return
      }
      cursor.continue()
    }
    req.onerror = () => reject(req.error ?? new Error(`Failed reading legacy store ${storeName}`))
  })
}

function clearNativeStores(
  idb: IDBDatabase,
  names: readonly string[],
  assertCurrent?: () => void
): Promise<void> {
  if (names.length === 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const tx = idb.transaction([...names], "readwrite")
    const requests = names.map((name) => tx.objectStore(name).clear())
    let scopeError: unknown
    if (assertCurrent) {
      // The final request can still abort the transaction. oncomplete is too late.
      requests[requests.length - 1].onsuccess = () => {
        try {
          assertCurrent()
        } catch (error) {
          scopeError = error
          tx.abort()
        }
      }
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error(`Clearing ${names.join(", ")} failed`))
    tx.onabort = () =>
      reject(scopeError ?? tx.error ?? new Error(`Clearing ${names.join(", ")} was aborted`))
  })
}

async function listLegacySnapshots(
  mainDb: Dexie,
  pluginId: string
): Promise<PluginDataSnapshotRecord[]> {
  const physical = mainDb.backendDB().objectStoreNames
  const declared = new Set(mainDb.tables.map((t) => t.name))
  const readable = ["pluginDataSnapshots", "pluginDataSnapshotRows"].every(
    (name) => physical.contains(name) && declared.has(name)
  )
  return readable ? listPluginDataSnapshots(mainDb, pluginId) : []
}

/** Undo what an interrupted cutover copied; `mainDb` still owns all of it. */
async function discardPartialCopy(pluginDb: Dexie, pluginId: string): Promise<void> {
  const stores = pluginDb.tables.filter(
    ({ name }) =>
      name.startsWith(`${pluginId}:`) ||
      name === "pluginDataSnapshots" ||
      name === "pluginDataSnapshotRows"
  )
  await pluginDb.transaction("rw", stores, async () => {
    await Promise.all(stores.map((store) => store.clear()))
  })
}

/**
 * Clear any untouched legacy `<pluginId>:*` stores and legacy `CogniaDB`
 * snapshots for `pluginId` without closing or bumping `mainDb`.
 *
 * Called by `clearPluginTables` and `removePluginTables(..., "purge")` so
 * deleting/purging a disabled pre-cutover plugin never resurrects deleted data
 * when the plugin is re-enabled later.
 */
export async function clearLegacyPluginDataInMainDb(
  mainDb: Dexie,
  pluginId: string,
  assertCurrent?: () => void
): Promise<string[]> {
  assertCurrent?.()
  if (!mainDb.isOpen()) {
    await mainDb.open()
    assertCurrent?.()
  }
  const legacyNames = legacyStoreNamesOf(mainDb, pluginId)
  if (legacyNames.length > 0) {
    await clearNativeStores(mainDb.backendDB(), legacyNames, assertCurrent)
  }

  const declared = new Set(mainDb.tables.map((t) => t.name))
  if (declared.has("pluginDataSnapshots") && declared.has("pluginDataSnapshotRows")) {
    await mainDb.transaction("rw", ["pluginDataSnapshots", "pluginDataSnapshotRows"], async () => {
      const records = await listPluginDataSnapshots(mainDb, pluginId)
      assertCurrent?.()
      if (records.length > 0) {
        await deletePluginDataSnapshotRecords(
          mainDb,
          records.map((r) => r.id)
        )
        assertCurrent?.()
      }
    })
  }
  return legacyNames
}

/**
 * Execute one-time, crash-safe, zero-reopen cutover of legacy plugin data and
 * snapshots from `mainDb` into `pluginDb`.
 */
export async function runLegacyPluginCutover(params: {
  mainDb: Dexie
  pluginDb: Dexie
  pluginId: string
  ensureStores?: (missingSchemas: Record<string, string>) => Promise<Dexie>
  yieldBetweenBatches?: () => Promise<void>
}): Promise<LegacyCutoverResult> {
  const { mainDb, pluginId } = params
  let pluginDb = params.pluginDb
  const yieldStep = params.yieldBetweenBatches ?? yieldToEventLoop

  if (!pluginDb.isOpen()) await pluginDb.open()
  const localMetaTable = () => pluginDb.table<PluginLocalMetaRow, string>("pluginDexieMeta")
  const existingLocal = await localMetaTable().get(pluginId)
  if (existingLocal?.cutoverState === "completed") {
    return { outcome: "noop", tablesCopied: 0, rowsCopied: 0, snapshotsCopied: 0 }
  }

  if (!mainDb.isOpen()) await mainDb.open()
  const legacyStores = inspectLegacyStoresInMainDb(mainDb, pluginId)
  const legacySnapshots = await listLegacySnapshots(mainDb, pluginId)
  const mainHasMeta = mainDb.tables.some((t) => t.name === "pluginDexieMeta")
  const legacyMeta = mainHasMeta
    ? ((await mainDb.table("pluginDexieMeta").get(pluginId)) as
        | {
            pluginId: string
            tableNames?: string[]
            appliedMigrationVersion?: number
            schemaFingerprint?: string
            storageBackend?: string
          }
        | undefined)
    : undefined

  // Before anything is decided: rows of an interrupted copy are not the
  // plugin's data, even when the source has become empty since.
  if (existingLocal?.cutoverState === "in_progress") {
    await discardPartialCopy(pluginDb, pluginId)
  }

  // Check if any legacy data actually exists.
  let totalLegacyRows = 0
  const sourceCounts = new Map<string, number>()
  for (const desc of legacyStores) {
    const count = await countNativeStore(mainDb.backendDB(), desc.name)
    sourceCounts.set(desc.name, count)
    totalLegacyRows += count
  }

  const now = Date.now()
  if (totalLegacyRows === 0 && legacySnapshots.length === 0) {
    if (legacyMeta?.tableNames?.length && !legacyMeta.storageBackend && legacyStores.length === 0) {
      loggers.manager.warn(
        `[plugin:${pluginId}] ${legacyMeta.tableNames.join(", ")} were registered in ${mainDb.name} ` +
          `but are gone from it: an earlier build dropped them while upgrading that database`
      )
    }
    await localMetaTable().put({
      ...(existingLocal ?? {
        pluginId,
        tableNames: [],
        dexieVersion: pluginDb.verno,
        appliedAt: now,
      }),
      ...(existingLocal?.appliedMigrationVersion === undefined &&
      legacyMeta?.appliedMigrationVersion !== undefined
        ? { appliedMigrationVersion: legacyMeta.appliedMigrationVersion }
        : {}),
      cutoverState: "completed",
      cutoverCompletedAt: now,
    })
    return { outcome: "noop", tablesCopied: 0, rowsCopied: 0, snapshotsCopied: 0 }
  }

  // Ensure every non-empty legacy store exists in `pluginDb` before writing.
  const declaredInPlugin = new Set(pluginDb.tables.map((t) => t.name))
  const missingSchemas: Record<string, string> = {}
  for (const desc of legacyStores) {
    if ((sourceCounts.get(desc.name) ?? 0) > 0 && !declaredInPlugin.has(desc.name)) {
      missingSchemas[desc.name] = desc.schema
    }
  }
  if (Object.keys(missingSchemas).length > 0 && params.ensureStores) {
    pluginDb = await params.ensureStores(missingSchemas)
  }

  const targetDataStores = legacyStores
    .filter((desc) => (sourceCounts.get(desc.name) ?? 0) > 0)
    .map((desc) => desc.name)

  // Mark cutover in progress before writing any rows.
  await localMetaTable().put({
    ...(existingLocal ?? {
      pluginId,
      tableNames: targetDataStores,
      dexieVersion: pluginDb.verno,
      appliedAt: now,
    }),
    tableNames: [...new Set([...(existingLocal?.tableNames ?? []), ...targetDataStores])],
    cutoverState: "in_progress",
  })

  const encryptedMain = mainDb.name.startsWith("cognia-account-")
  const mainCipher = encryptedMain ? getActiveAccountContentCipher(mainDb.name) : null
  if (encryptedMain && !mainCipher) {
    throw new Error(`Account content cipher is locked for ${mainDb.name} during plugin cutover.`)
  }

  // Copy each non-empty legacy store in bounded batches, yielding between batches.
  let rowsCopied = 0
  let tablesCopied = 0
  for (const desc of legacyStores) {
    const expectedCount = sourceCounts.get(desc.name) ?? 0
    if (expectedCount === 0) continue
    if (!pluginDb.tables.some((t) => t.name === desc.name)) {
      throw new Error(`Plugin database ${pluginDb.name} is missing target store ${desc.name}`)
    }

    let lastKey: IDBValidKey | undefined
    let tableCopied = 0
    while (true) {
      const batch = await readNativeBatch(
        mainDb.backendDB(),
        desc.name,
        lastKey,
        CUTOVER_BATCH_ROWS
      )
      if (batch.length === 0) break
      lastKey = batch[batch.length - 1].key

      const decodedValues: unknown[] = []
      const outboundKeys: IDBValidKey[] = []
      for (const entry of batch) {
        let value = mainCipher
          ? await decryptStoredRow(mainCipher, desc.name, entry.value, entry.key)
          : entry.value
        if (
          typeof desc.keyPath === "string" &&
          desc.autoIncrement &&
          value !== null &&
          typeof value === "object"
        ) {
          const record = value as Record<string, unknown>
          const currentKey = Dexie.getByKeyPath(record, desc.keyPath)
          if (currentKey === undefined || currentKey === null) {
            value = { ...record }
            Dexie.setByKeyPath(value as Record<string, unknown>, desc.keyPath, entry.key)
          }
        }
        decodedValues.push(value)
        if (desc.keyPath === null) outboundKeys.push(entry.key)
      }

      const targetTable = pluginDb.table(desc.name)
      if (desc.keyPath === null) {
        await targetTable.bulkPut(decodedValues, outboundKeys as never)
      } else {
        await targetTable.bulkPut(decodedValues)
      }
      tableCopied += batch.length
      if (batch.length === CUTOVER_BATCH_ROWS) {
        await yieldStep()
      }
    }

    // Verify exact row count before continuing.
    const verifiedCount = await pluginDb.table(desc.name).count()
    if (verifiedCount < expectedCount || tableCopied !== expectedCount) {
      throw new Error(
        `Plugin cutover verification mismatch for ${desc.name}: expected ${expectedCount}, copied ${tableCopied}, target has ${verifiedCount}`
      )
    }
    rowsCopied += tableCopied
    tablesCopied += 1
  }

  // Copy ADR-0258 pre-migration snapshots into pluginDb, chunk by chunk.
  if (legacySnapshots.length > 0) {
    await copyPluginDataSnapshots(mainDb, pluginDb, pluginId, legacySnapshots, yieldStep)
  }

  // Commit completion atomically in pluginDb.
  const completedAt = Date.now()
  const dexieVersion = pluginDb.verno
  await pluginDb.transaction("rw", localMetaTable(), async () => {
    const latestLocal = await localMetaTable().get(pluginId)
    const versions = [
      latestLocal?.appliedMigrationVersion,
      legacyMeta?.appliedMigrationVersion,
    ].filter((version) => version !== undefined)
    await localMetaTable().put({
      ...(latestLocal ?? { pluginId, tableNames: [], dexieVersion, appliedAt: completedAt }),
      ...(versions.length > 0 ? { appliedMigrationVersion: Math.max(...versions) } : {}),
      tableNames: [...new Set([...(latestLocal?.tableNames ?? []), ...targetDataStores])],
      cutoverState: "completed",
      cutoverCompletedAt: completedAt,
    })
  })

  // Update lightweight discovery directory in CogniaDB & prune migrated legacy
  // snapshot rows from CogniaDB (ordinary writes, zero CogniaDB schema bump).
  if (mainHasMeta) {
    try {
      const dirTable = mainDb.table("pluginDexieMeta")
      const dirRow = (await dirTable.get(pluginId)) as Record<string, unknown> | undefined
      await dirTable.put({
        ...(dirRow ?? {}),
        pluginId,
        tableNames: [
          ...new Set([
            ...((dirRow?.tableNames as string[] | undefined) ?? []),
            ...targetDataStores,
          ]),
        ],
        dexieVersion: pluginDb.verno,
        appliedAt: (dirRow?.appliedAt as number | undefined) ?? completedAt,
        storageBackend: "dedicated-v1",
        dbName: pluginDb.name,
        cutoverCompletedAt: completedAt,
      })
    } catch {
      // Directory update is best-effort; pluginDb holds authoritative completion.
    }
  }

  if (legacySnapshots.length > 0) {
    try {
      await deletePluginDataSnapshotRecords(
        mainDb,
        legacySnapshots.map((r) => r.id)
      )
    } catch {
      // Legacy snapshot cleanup is best-effort; pluginDb owns authoritative snapshots.
    }
  }

  return {
    outcome: "migrated",
    tablesCopied,
    rowsCopied,
    snapshotsCopied: legacySnapshots.length,
  }
}
