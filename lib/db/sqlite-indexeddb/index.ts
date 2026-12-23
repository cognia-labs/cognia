/**
 * `sqlite-indexeddb` — W3C IndexedDB implementation backed by Node's built-in
 * `node:sqlite` (`DatabaseSync` / `StatementSync`), supporting true on-disk
 * WAL on-demand storage AND `:memory:` test mode.
 */
import Dexie from "dexie"

import { SqliteDOMStringList, SqliteIDBVersionChangeEvent } from "./errors"
import { SqliteIDBCursor, SqliteIDBCursorWithValue } from "./idb-cursor"
import { SqliteIDBDatabase, type CommittedStoresListener } from "./idb-database"
import {
  createRebindableIdbFactory,
  SqliteIDBFactory,
  type RebindableIDBFactory,
  type SqliteIDBFactoryOptions,
} from "./idb-factory"
import { SqliteIDBOpenDBRequest, SqliteIDBRequest } from "./idb-request"
import { SqliteIDBIndex, SqliteIDBObjectStore, SqliteIDBRecord } from "./idb-store-index"
import { setGlobalStrictTransactionDeactivation, SqliteIDBTransaction } from "./idb-transaction"
import { SqliteIDBKeyRange } from "./key-codec"

export {
  acquireWriterLease,
  BINARY_PRUNE_GRACE_MS,
  binaryDir,
  hasLiveWriter,
  holdBinaries,
  INLINE_BINARY_LIMIT,
  pruneBinaries,
  readBinarySync,
  syncDirectorySync,
  verifyBinarySync,
  writeBinaryAsync,
  writeBinarySync,
  WriterBusyError,
  type WriterLeaseStore,
} from "./binary-store"

export {
  AbortError,
  ConstraintError,
  DataCloneError,
  DataError,
  InvalidAccessError,
  InvalidStateError,
  NotFoundError,
  ReadOnlyError,
  SqliteDOMStringList,
  SqliteEvent,
  SqliteEventTarget,
  SqliteIDBVersionChangeEvent,
  TransactionInactiveError,
  UnknownError,
  VersionError,
} from "./errors"

export {
  cmp,
  cmpKeys,
  compareEncodedKeys,
  decodeIdbKey,
  encodeIdbKey,
  extractKey,
  SqliteIDBKeyRange,
  valueToKey,
  type IdbValidKey,
} from "./key-codec"

export { SQLITE_IDB_SCHEMA_FORMAT } from "./sqlite-file"

export {
  compactSqliteIdbFile,
  SqliteDbEngine,
  SqliteIdbVerifyError,
  verifySqliteIdbFile,
  type MaintenanceResult,
  type SqliteEngineOptions,
  type SqliteIdbCheck,
  type SqliteIdbVerifyResult,
} from "./sqlite-backend"

export {
  collectBinaryRefsFromValue,
  decodeStoredValue,
  prepareValueForStorage,
  VALUE_CODEC_ENVELOPE,
  VALUE_CODEC_JSON,
} from "./value-codec"

export {
  createRebindableIdbFactory,
  SqliteIDBCursor,
  SqliteIDBCursorWithValue,
  SqliteIDBDatabase,
  SqliteIDBFactory,
  SqliteIDBIndex,
  SqliteIDBObjectStore,
  SqliteIDBOpenDBRequest,
  SqliteIDBRecord,
  SqliteIDBRequest,
  SqliteIDBTransaction,
  type CommittedStoresListener,
  type RebindableIDBFactory,
  type SqliteIDBFactoryOptions,
}

// Standard W3C global alias exports (drop-in API surface matching `fake-indexeddb`)
export {
  SqliteIDBCursor as IDBCursor,
  SqliteIDBCursorWithValue as IDBCursorWithValue,
  SqliteIDBDatabase as IDBDatabase,
  SqliteIDBFactory as IDBFactory,
  SqliteIDBIndex as IDBIndex,
  SqliteIDBKeyRange as IDBKeyRange,
  SqliteIDBObjectStore as IDBObjectStore,
  SqliteIDBOpenDBRequest as IDBOpenDBRequest,
  SqliteIDBRecord as IDBRecord,
  SqliteIDBRequest as IDBRequest,
  SqliteIDBTransaction as IDBTransaction,
  SqliteIDBVersionChangeEvent as IDBVersionChangeEvent,
}

export interface InstallSqliteIndexedDbOptions extends SqliteIDBFactoryOptions {
  /** Override an existing `globalThis.indexedDB` if present (default true). */
  force?: boolean
  /** Use a rebindable factory wrapper (default false). */
  rebindable?: boolean
  /** Custom global target (defaults to `globalThis`). */
  target?: Record<string, unknown>
}

const REBINDABLE_SYMBOL = Symbol.for("cognia.sqliteIndexedDb.rebindableFactory")

/**
 * Install the `node:sqlite`-backed IndexedDB implementation and all W3C `IDB*`
 * constructors onto `target` (default `globalThis`) and rebind
 * `Dexie.dependencies`.
 */
export function installSqliteIndexedDb(
  options: InstallSqliteIndexedDbOptions = { mode: "memory" }
): SqliteIDBFactory {
  const g = (options.target ?? globalThis) as Record<string, unknown>
  const force = options.force ?? true
  const factory = new SqliteIDBFactory(options)

  // Always install W3C constructors so spies like `jest.spyOn(IDBDatabase.prototype, ...)`
  // and `instanceof` checks work consistently across Node and jsdom.
  const globals: Record<string, unknown> = {
    DOMStringList: g.DOMStringList ?? SqliteDOMStringList,
    IDBCursor: SqliteIDBCursor,
    IDBCursorWithValue: SqliteIDBCursorWithValue,
    IDBDatabase: SqliteIDBDatabase,
    IDBFactory: SqliteIDBFactory,
    IDBIndex: SqliteIDBIndex,
    IDBKeyRange: SqliteIDBKeyRange,
    IDBObjectStore: SqliteIDBObjectStore,
    IDBOpenDBRequest: SqliteIDBOpenDBRequest,
    IDBRecord: SqliteIDBRecord,
    IDBRequest: SqliteIDBRequest,
    IDBTransaction: SqliteIDBTransaction,
    IDBVersionChangeEvent: SqliteIDBVersionChangeEvent,
  }
  for (const [key, val] of Object.entries(globals)) {
    if (force || g[key] === undefined) {
      Object.defineProperty(g, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: val,
      })
    }
  }

  const gSymbols = g as Record<PropertyKey, unknown>
  const existingProxy = gSymbols[REBINDABLE_SYMBOL] as RebindableIDBFactory | undefined
  let installedFactory: IDBFactory
  if (existingProxy && (force || g.indexedDB === existingProxy)) {
    existingProxy.rebind(factory)
    installedFactory = existingProxy
  } else if (options.rebindable) {
    const proxy = createRebindableIdbFactory(factory)
    gSymbols[REBINDABLE_SYMBOL] = proxy
    installedFactory = proxy
  } else {
    installedFactory = factory
  }

  if (force || g.indexedDB === undefined) {
    Object.defineProperty(g, "indexedDB", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: installedFactory,
    })
  }

  if (g === (globalThis as unknown as Record<string, unknown>)) {
    Dexie.dependencies.indexedDB = g.indexedDB as IDBFactory
    Dexie.dependencies.IDBKeyRange = g.IDBKeyRange as typeof IDBKeyRange
  }

  return factory
}

export async function withStrictTransactionDeactivation<T>(run: () => Promise<T>): Promise<T> {
  setGlobalStrictTransactionDeactivation(true)
  try {
    return await run()
  } finally {
    setGlobalStrictTransactionDeactivation(false)
  }
}

/** Return the active `SqliteIDBFactory` installed on `globalThis`, if any. */
export function getActiveSqliteIdbFactory(
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): SqliteIDBFactory | null {
  const proxy = (target as Record<PropertyKey, unknown>)[REBINDABLE_SYMBOL] as
    RebindableIDBFactory | undefined
  if (proxy && target.indexedDB === proxy) return proxy.current()
  if (target.indexedDB instanceof SqliteIDBFactory) return target.indexedDB
  return null
}

/**
 * Default in-memory `IDBFactory` instance (drop-in compatibility with
 * `import indexedDB from "fake-indexeddb"` / `import { indexedDB } from "fake-indexeddb"`).
 */
export const indexedDB: SqliteIDBFactory = new SqliteIDBFactory({ mode: "memory" })
export default indexedDB
