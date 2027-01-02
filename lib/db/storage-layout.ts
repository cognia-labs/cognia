/**
 * The storage-layout marker: proof that a local database was created by the
 * schema this build declares, rather than by an older one.
 *
 * `lib/db/schema.ts` no longer carries a version chain, so there are no
 * `upgrade()` hooks to carry a pre-existing database forward. Dexie would still
 * happily open one: raising the declared version creates the missing stores and
 * leaves every existing row untouched, which looks like a clean upgrade and is
 * not one. Rows written under the old layout keep their old shape, and the code
 * reading them assumes the new shape.
 *
 * So the marker is the gate. A database that does not carry one was written by
 * a layout this build cannot reason about, and boot refuses it instead of
 * opening it and being subtly wrong. Refusing is not deleting: the data stays
 * on disk and the user chooses whether to reset.
 *
 * The probe deliberately opens with NO version declared, because declaring one
 * is the very act that would upgrade the database we are trying to inspect. It
 * goes to IndexedDB directly: Dexie would describe every store and index of a
 * 430-store database, twice, to read one row before the real open.
 */

import Dexie from "dexie"

import { withFusionDatabase } from "@/lib/router-fusion/gate/database-name"
import { deletePluginDatabasesForMain } from "./plugin-databases"

import { CURRENT_SCHEMA_VERSION } from "./schema"

/**
 * Identifies the storage ARCHITECTURE, not the schema version. Change it when
 * the set or the ownership of databases changes (for example when profile and
 * target data split into separate databases), which invalidates every database
 * written under the previous arrangement.
 */
export const STORAGE_LAYOUT = "single-database"

export const STORAGE_LAYOUT_TABLE = "storageLayout"
export const STORAGE_LAYOUT_ID = "singleton"

export interface StorageLayoutMarker {
  id: typeof STORAGE_LAYOUT_ID
  layout: string
  schemaVersion: number
  writtenAt: number
}

export type UnsupportedLocalSchemaReason =
  /** No marker store at all, so the database predates the marker entirely. */
  | "missing-marker"
  /** Written under a different storage architecture. */
  | "layout-mismatch"
  /** Written by a newer build. Opening it would not downgrade the rows. */
  | "newer-schema"

export class UnsupportedLocalSchemaError extends Error {
  readonly name = "UnsupportedLocalSchemaError"
  readonly databaseName: string
  readonly reason: UnsupportedLocalSchemaReason
  readonly found?: { layout?: string; schemaVersion?: number }

  constructor(
    databaseName: string,
    reason: UnsupportedLocalSchemaReason,
    found?: { layout?: string; schemaVersion?: number }
  ) {
    super(
      `Local database ${databaseName} was not written by this build (${reason}). ` +
        `Expected layout ${STORAGE_LAYOUT} at schema version ${CURRENT_SCHEMA_VERSION} or lower.`
    )
    this.databaseName = databaseName
    this.reason = reason
    this.found = found
  }
}

/** What a database says about itself before anything declares a version for it. */
export interface StoredLayout {
  hasMarkerStore: boolean
  marker?: StorageLayoutMarker
}

export interface StorageLayoutDependencies {
  /** `undefined` when the database does not exist. Must not leave one behind. */
  readLayout: (databaseName: string) => Promise<StoredLayout | undefined>
  databaseExists: (databaseName: string) => Promise<boolean>
  openProbe: (databaseName: string) => Dexie
  deleteDatabase: (databaseName: string) => Promise<void>
  listDatabaseNames?: () => Promise<string[]>
}

const defaultDependencies: StorageLayoutDependencies = {
  readLayout: readStoredLayout,
  databaseExists: (databaseName) => Dexie.exists(databaseName),
  // No `.version()` call: Dexie opens at whatever version is on disk and
  // reports the stores it finds, without triggering an upgrade.
  openProbe: (databaseName) => new Dexie(databaseName),
  deleteDatabase: (databaseName) => Dexie.delete(databaseName),
}

function readStoredLayout(databaseName: string): Promise<StoredLayout | undefined> {
  const factory = Dexie.dependencies.indexedDB
  return new Promise((resolve, reject) => {
    const opening = factory.open(databaseName)
    let missing = false
    opening.onupgradeneeded = () => {
      // Opening a name that does not exist creates it. Undo that, and delete
      // as well: some engines keep the empty database after the abort.
      missing = true
      opening.transaction?.abort()
      opening.result.close()
      const removal = factory.deleteDatabase(databaseName)
      removal.onsuccess = removal.onerror = () => resolve(undefined)
    }
    opening.onerror = (event) => {
      event.preventDefault()
      if (!missing) reject(opening.error)
    }
    opening.onsuccess = () => {
      const database = opening.result
      database.onversionchange = () => database.close()
      const settle = (finish: () => void) => {
        database.close()
        finish()
      }
      if (!database.objectStoreNames.contains(STORAGE_LAYOUT_TABLE)) {
        settle(() => resolve({ hasMarkerStore: false }))
        return
      }
      try {
        const reading = database
          .transaction(STORAGE_LAYOUT_TABLE, "readonly")
          .objectStore(STORAGE_LAYOUT_TABLE)
          .get(STORAGE_LAYOUT_ID)
        reading.onsuccess = () =>
          settle(() => resolve({ hasMarkerStore: true, marker: reading.result }))
        reading.onerror = () => settle(() => reject(reading.error))
      } catch (error) {
        settle(() => reject(error))
      }
    }
  })
}

/**
 * Throw unless the database on disk is one this build may open.
 *
 * Silent success covers two shapes that are both fine:
 *   - the database does not exist yet, so opening it creates it, and
 *   - the marker STORE exists but holds no row, which is the window between
 *     this build creating the database and `writeStorageLayoutMarker` running.
 *     Only a missing store means "written by an older layout".
 */
export async function assertStorageLayoutSupported(
  databaseName: string,
  dependencies: StorageLayoutDependencies = defaultDependencies
): Promise<void> {
  const stored = await dependencies.readLayout(databaseName)
  if (!stored) return
  if (!stored.hasMarkerStore) {
    throw new UnsupportedLocalSchemaError(databaseName, "missing-marker")
  }
  const { marker } = stored
  if (!marker) return
  if (marker.layout !== STORAGE_LAYOUT) {
    throw new UnsupportedLocalSchemaError(databaseName, "layout-mismatch", {
      layout: marker.layout,
      schemaVersion: marker.schemaVersion,
    })
  }
  // A LOWER stored version is an ordinary forward move within this layout:
  // the new declaration adds stores and leaves rows alone. Only a higher one
  // is unsafe, because this build cannot know what the newer one changed.
  if (marker.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new UnsupportedLocalSchemaError(databaseName, "newer-schema", {
      layout: marker.layout,
      schemaVersion: marker.schemaVersion,
    })
  }
}

/** Stamp the open database as belonging to this build. Idempotent. */
export async function writeStorageLayoutMarker(database: {
  table: (name: string) => { put: (row: StorageLayoutMarker) => Promise<unknown> }
}): Promise<void> {
  await database.table(STORAGE_LAYOUT_TABLE).put({
    id: STORAGE_LAYOUT_ID,
    layout: STORAGE_LAYOUT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    writtenAt: Date.now(),
  })
}

/**
 * Destroy a refused database so the next boot starts clean.
 *
 * Only ever called from an explicit user action. Deletion is verified, because
 * a delete that silently did nothing would loop the user through the same
 * refusal on every launch with no way out. The Router + Fusion ledger beside
 * the database describes sessions that are about to stop existing, so it goes
 * too (a no-op when Router + Fusion was never switched on).
 */
export async function resetLocalDatabase(
  databaseName: string,
  dependencies: StorageLayoutDependencies = defaultDependencies
): Promise<void> {
  // Delete per-plugin sibling DBs first so the best-effort directory probe on
  // `databaseName` can still run when `databaseName` is readable; corrupt DBs
  // fall back safely to `listDatabaseNames()`.
  await deletePluginDatabasesForMain(databaseName, {
    listDatabaseNames: dependencies.listDatabaseNames,
    databaseExists: dependencies.databaseExists,
    openProbe: dependencies.openProbe,
    deleteDatabase: dependencies.deleteDatabase,
    verifyDeleted: true,
  })
  for (const name of withFusionDatabase(databaseName)) {
    await dependencies.deleteDatabase(name)
    if (await dependencies.databaseExists(name)) {
      throw new Error(`Local database ${name} could not be deleted.`)
    }
  }
}
