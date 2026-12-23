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
  /**
   * Throw {@link PluginDatabaseDiscoveryError} when neither route could be
   * read, instead of returning an empty list. Set it wherever "no plugin
   * databases" would be reported as "nothing left to delete".
   */
  requireVerified?: boolean
}

export interface PluginDatabaseDeletionDeps extends PluginDatabaseDiscoveryDeps {
  deleteDatabase?: (databaseName: string) => Promise<void>
  /** Throw unless every plugin database was found and is really gone. */
  verifyDeleted?: boolean
}

/** Neither the browser's database list nor the main database's directory could be read. */
export class PluginDatabaseDiscoveryError extends Error {
  constructor(databaseName: string) {
    super(`The plugin databases of ${databaseName} could not be listed.`)
    this.name = "PluginDatabaseDiscoveryError"
  }
}

/**
 * Schema-less probe of `mainDatabaseName`'s `pluginDexieMeta` directory table.
 * Never instantiates `CogniaDB` or attaches encryption middleware. Resolves
 * `undefined` when the directory could not be read: the main database is
 * absent, corrupt, refused by `storage-layout.ts`, or locked.
 */
async function probeDirectoryPluginDbNames(
  mainDatabaseName: string,
  deps: PluginDatabaseDiscoveryDeps
): Promise<string[] | undefined> {
  const exists = deps.databaseExists ?? ((name) => Dexie.exists(name))
  try {
    if (!(await exists(mainDatabaseName))) return undefined
  } catch {
    return undefined
  }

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
    return undefined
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
 *  2. Schema-less probe of `mainDatabaseName`'s `pluginDexieMeta` directory
 *     (fallback when `indexedDB.databases()` is unavailable or incomplete on
 *     WKWebView/Safari).
 *
 * Either route alone is enough. See `requireVerified` for neither.
 */
export async function listPluginDatabaseNamesForMain(
  mainDatabaseName: string,
  deps: PluginDatabaseDiscoveryDeps = {}
): Promise<string[]> {
  if (!mainDatabaseName) return []
  const listNames = deps.listDatabaseNames ?? (() => Dexie.getDatabaseNames())
  const [fromFactory, fromDirectory] = await Promise.all([
    Promise.resolve()
      .then(listNames)
      .then((names) => names.filter((name) => isPluginDatabaseOf(name, mainDatabaseName)))
      .catch(() => undefined),
    probeDirectoryPluginDbNames(mainDatabaseName, deps),
  ])
  if (deps.requireVerified && !fromFactory && !fromDirectory)
    throw new PluginDatabaseDiscoveryError(mainDatabaseName)
  return [...new Set([...(fromFactory ?? []), ...(fromDirectory ?? [])])].sort()
}

/**
 * Close live handles and delete every per-plugin sibling IndexedDB owned by
 * `mainDatabaseName`. When `verifyDeleted` is true, throws if they could not be
 * listed or if any deleted DB still reports `databaseExists(name) === true`.
 */
export async function deletePluginDatabasesForMain(
  mainDatabaseName: string,
  deps: PluginDatabaseDeletionDeps = {}
): Promise<string[]> {
  const names = await listPluginDatabaseNamesForMain(mainDatabaseName, {
    ...deps,
    requireVerified: deps.requireVerified ?? deps.verifyDeleted,
  })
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
