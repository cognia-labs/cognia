/**
 * Foundation-layer discovery, handle-closer registry, and cascade deletion for
 * per-(mainDatabaseName, pluginId) sibling IndexedDB databases.
 *
 * Lives in `foundation` (`lib/db/`) so `storage-layout.ts`, `target-registry.ts`,
 * `storage-manager.ts`, and `account-store.ts` can close and delete sibling
 * plugin DBs without importing `lib/plugin/*` (`kernel`, ADR-0250 §14 G2).
 */

import Dexie from "dexie"
import { isPluginDatabaseOf, pluginDatabaseName } from "@/lib/runtime/plugin-database-name"

type PluginDbCloser = (databaseName: string) => void

const registeredClosers = new Set<PluginDbCloser>()

/**
 * Register a callback that closes and evicts any cached live handle for
 * `databaseName`. Called by `lib/plugin/dexie/plugin-db-manager.ts` (`kernel`)
 * at module initialization so `foundation` deletion paths never block on live
 * plugin connections.
 */
export function registerPluginDatabaseCloser(closer: PluginDbCloser): () => void {
  registeredClosers.add(closer)
  return () => {
    registeredClosers.delete(closer)
  }
}

/** Notify every registered closer to release live handles for `databaseName`. */
export function closeRegisteredPluginDatabase(databaseName: string): void {
  for (const closer of [...registeredClosers]) {
    try {
      closer(databaseName)
    } catch {
      // Closer cleanup is best-effort; never abort a deletion cascade.
    }
  }
}

export interface PluginDatabaseDiscoveryDeps {
  listDatabaseNames?: () => Promise<string[]>
  databaseExists?: (databaseName: string) => Promise<boolean>
  openProbe?: (databaseName: string) => Dexie
}

export interface PluginDatabaseDeletionDeps extends PluginDatabaseDiscoveryDeps {
  deleteDatabase?: (databaseName: string) => Promise<void>
  verifyDeleted?: boolean
}

async function defaultListDatabaseNames(): Promise<string[]> {
  try {
    return await Dexie.getDatabaseNames()
  } catch {
    return []
  }
}

/**
 * Best-effort, schema-less probe of `mainDatabaseName`'s `pluginDexieMeta`
 * directory table. Never instantiates `CogniaDB` or attaches encryption
 * middleware, and silently returns `[]` if `mainDatabaseName` is absent,
 * corrupt, refused by `storage-layout.ts`, or locked.
 */
async function probeDirectoryPluginDbNames(
  mainDatabaseName: string,
  deps: PluginDatabaseDiscoveryDeps
): Promise<string[]> {
  const exists = deps.databaseExists ?? ((name) => Dexie.exists(name))
  let present = false
  try {
    present = await exists(mainDatabaseName)
  } catch {
    return []
  }
  if (!present) return []

  const probe = deps.openProbe ? deps.openProbe(mainDatabaseName) : new Dexie(mainDatabaseName)
  try {
    await probe.open()
    const hasMeta = probe.tables.some((table) => table.name === "pluginDexieMeta")
    if (!hasMeta) return []
    const rows = (await probe.table("pluginDexieMeta").toArray()) as Array<{
      pluginId?: unknown
      dbName?: unknown
    }>
    const names: string[] = []
    for (const row of rows) {
      if (typeof row?.dbName === "string" && isPluginDatabaseOf(row.dbName, mainDatabaseName)) {
        names.push(row.dbName)
      } else if (typeof row?.pluginId === "string" && row.pluginId) {
        names.push(pluginDatabaseName(mainDatabaseName, row.pluginId))
      }
    }
    return names
  } catch {
    return []
  } finally {
    try {
      probe.close()
    } catch {
      // Ignore probe close errors on corrupt DBs.
    }
  }
}

/**
 * Enumerate every per-plugin sibling IndexedDB owned by `mainDatabaseName` via
 * dual discovery:
 *  1. `listDatabaseNames()` (defaulting to `Dexie.getDatabaseNames()`), filtered
 *     by `isPluginDatabaseOf(name, mainDatabaseName)`; AND
 *  2. Best-effort schema-less probe of `mainDatabaseName`'s `pluginDexieMeta`
 *     directory (fallback when `indexedDB.databases()` is unavailable or
 *     incomplete on WKWebView/Safari).
 */
export async function listPluginDatabaseNamesForMain(
  mainDatabaseName: string,
  deps: PluginDatabaseDiscoveryDeps = {}
): Promise<string[]> {
  if (!mainDatabaseName) return []
  const listNames = deps.listDatabaseNames ?? defaultListDatabaseNames
  const [fromFactory, fromDirectory] = await Promise.all([
    listNames()
      .then((names) => names.filter((name) => isPluginDatabaseOf(name, mainDatabaseName)))
      .catch(() => [] as string[]),
    probeDirectoryPluginDbNames(mainDatabaseName, deps),
  ])
  return [...new Set([...fromFactory, ...fromDirectory])].sort()
}

/**
 * Close live handles and delete every per-plugin sibling IndexedDB owned by
 * `mainDatabaseName`. When `verifyDeleted` is true, throws if any deleted DB
 * still reports `databaseExists(name) === true`.
 */
export async function deletePluginDatabasesForMain(
  mainDatabaseName: string,
  deps: PluginDatabaseDeletionDeps = {}
): Promise<string[]> {
  const names = await listPluginDatabaseNamesForMain(mainDatabaseName, deps)
  const deleteDb = deps.deleteDatabase ?? ((name) => Dexie.delete(name))
  const exists = deps.databaseExists ?? ((name) => Dexie.exists(name))

  for (const name of names) {
    closeRegisteredPluginDatabase(name)
    await deleteDb(name)
    if (deps.verifyDeleted && (await exists(name))) {
      throw new Error(`Plugin database ${name} could not be deleted.`)
    }
  }
  return names
}
