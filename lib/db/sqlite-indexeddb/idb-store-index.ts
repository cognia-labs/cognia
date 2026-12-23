/**
 * W3C IDBObjectStore, IDBIndex, and IDBRecord implementations backed by
 * `SqliteDbEngine` (including full IDB 3.0 `getAll(options)`,
 * `getAllKeys(options)`, and `getAllRecords(options)`).
 */
import {
  ConstraintError,
  DataError,
  InvalidAccessError,
  InvalidStateError,
  NotFoundError,
  ReadOnlyError,
  SqliteDOMStringList,
} from "./errors"
import {
  SqliteIDBCursor,
  SqliteIDBCursorWithValue,
  type CursorSourceLike,
  type CursorTransactionLike,
} from "./idb-cursor"
import { SqliteIDBRequest } from "./idb-request"
import {
  canInjectKey,
  extractKey,
  isKeyRangeLike,
  normalizeQueryRange,
  type IdbValidKey,
  type SqliteIDBKeyRange,
  validateKeyPath,
  valueToKey,
} from "./key-codec"
import type { DatabaseMeta, IndexMeta, ObjectStoreMeta } from "./sqlite-backend"
import { prepareValueForStorage } from "./value-codec"

const VALID_DIRECTIONS: ReadonlySet<string> = new Set(["next", "nextunique", "prev", "prevunique"])

export class SqliteIDBRecord {
  readonly key: IdbValidKey
  readonly primaryKey: IdbValidKey
  readonly value: unknown

  constructor(key: IdbValidKey, primaryKey: IdbValidKey, value: unknown) {
    this.key = key
    this.primaryKey = primaryKey
    this.value = value
  }

  get [Symbol.toStringTag](): string {
    return "IDBRecord"
  }
}

interface ParsedGetAllOptions {
  range: SqliteIDBKeyRange | undefined
  count: number | undefined
  direction: IDBCursorDirection
}

function isGetAllOptionsDict(arg: unknown): arg is {
  query?: unknown
  count?: number
  direction?: IDBCursorDirection
} {
  if (arg === null || typeof arg !== "object") return false
  if (
    Array.isArray(arg) ||
    arg instanceof Date ||
    arg instanceof ArrayBuffer ||
    ArrayBuffer.isView(arg)
  ) {
    return false
  }
  if (isKeyRangeLike(arg)) return false
  return "query" in arg || "count" in arg || "direction" in arg || Object.keys(arg).length === 0
}

function parseGetAllArgs(queryOrOptions?: unknown, countArg?: number): ParsedGetAllOptions {
  if (isGetAllOptionsDict(queryOrOptions)) {
    const dir = queryOrOptions.direction ?? "next"
    if (!VALID_DIRECTIONS.has(dir)) {
      throw new TypeError(`Invalid cursor direction "${String(dir)}".`)
    }
    const count =
      queryOrOptions.count === undefined || queryOrOptions.count === 0
        ? undefined
        : Math.max(0, Math.floor(Number(queryOrOptions.count)))
    return {
      range: normalizeQueryRange(queryOrOptions.query, false),
      count,
      direction: dir,
    }
  }
  const count =
    countArg === undefined || countArg === 0 ? undefined : Math.max(0, Math.floor(Number(countArg)))
  return {
    range: normalizeQueryRange(queryOrOptions, false),
    count,
    direction: "next",
  }
}

function validateDirection(direction?: IDBCursorDirection): IDBCursorDirection {
  const dir = direction ?? "next"
  if (!VALID_DIRECTIONS.has(dir)) {
    throw new TypeError(`Invalid cursor direction "${String(dir)}".`)
  }
  return dir
}

export interface StoreTransactionLike extends CursorTransactionLike {
  readonly _dbMeta: DatabaseMeta
  _assertVersionChange(): void
  _isStoreDeleted(storeId: number): boolean
  _isIndexDeleted(indexId: number): boolean
  _markIndexDeleted(indexId: number): void
  _renameStoreInScope(oldName: string, newName: string): void
}

export class SqliteIDBIndex implements CursorSourceLike {
  readonly _isIndex = true
  readonly _storeMeta: ObjectStoreMeta
  readonly _indexMeta: IndexMeta
  readonly objectStore: SqliteIDBObjectStore
  readonly transaction: StoreTransactionLike

  constructor(objectStore: SqliteIDBObjectStore, indexMeta: IndexMeta) {
    this.objectStore = objectStore
    this.transaction = objectStore.transaction
    this._storeMeta = objectStore._storeMeta
    this._indexMeta = indexMeta
  }

  get name(): string {
    return this._indexMeta.name
  }

  set name(newName: string) {
    const tx = this.transaction
    tx._assertVersionChange()
    tx._requireActive()
    if (this._isDeleted()) throw new InvalidStateError("This index has been deleted.")
    const next = String(newName)
    if (next === this._indexMeta.name) return
    if (this._storeMeta.indexes.has(next)) {
      throw new ConstraintError(`An index named "${next}" already exists.`)
    }
    tx._execRequest(
      null,
      (conn) => {
        tx._engine.renameIndex(conn, this._storeMeta, this._indexMeta, next)
        return undefined
      },
      { mutating: true, storeName: this._storeMeta.name }
    )
  }

  get keyPath(): string | string[] {
    return Array.isArray(this._indexMeta.keyPath)
      ? [...this._indexMeta.keyPath]
      : this._indexMeta.keyPath
  }

  get multiEntry(): boolean {
    return this._indexMeta.multiEntry
  }

  get unique(): boolean {
    return this._indexMeta.unique
  }

  private _isDeleted(): boolean {
    return (
      this.transaction._isStoreDeleted(this._storeMeta.id) ||
      this.transaction._isIndexDeleted(this._indexMeta.id)
    )
  }

  private _checkReady(): void {
    if (this._isDeleted())
      throw new InvalidStateError("This index or its object store was deleted.")
    this.transaction._requireActive()
  }

  get(key: unknown): SqliteIDBRequest<unknown> {
    if (arguments.length === 0) throw new TypeError("IDBIndex.get requires 1 argument.")
    this._checkReady()
    const range = normalizeQueryRange(key, true)!
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getIndexValue(conn, this._indexMeta, range)
    )
  }

  getKey(key: unknown): SqliteIDBRequest<IdbValidKey | undefined> {
    if (arguments.length === 0) throw new TypeError("IDBIndex.getKey requires 1 argument.")
    this._checkReady()
    const range = normalizeQueryRange(key, true)!
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getIndexKey(conn, this._indexMeta, range)
    )
  }

  getAll(queryOrOptions?: unknown, count?: number): SqliteIDBRequest<unknown[]> {
    this._checkReady()
    const opts = parseGetAllArgs(queryOrOptions, count)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getAllIndexValues(
        conn,
        this._indexMeta,
        opts.range,
        opts.count,
        opts.direction
      )
    )
  }

  getAllKeys(queryOrOptions?: unknown, count?: number): SqliteIDBRequest<IdbValidKey[]> {
    this._checkReady()
    const opts = parseGetAllArgs(queryOrOptions, count)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getAllIndexKeys(
        conn,
        this._indexMeta,
        opts.range,
        opts.count,
        opts.direction
      )
    )
  }

  getAllRecords(options?: unknown): SqliteIDBRequest<SqliteIDBRecord[]> {
    this._checkReady()
    const opts = parseGetAllArgs(options)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine
        .getAllIndexRecords(conn, this._indexMeta, opts.range, opts.count, opts.direction)
        .map((r) => new SqliteIDBRecord(r.key, r.primaryKey, r.value))
    )
  }

  count(key?: unknown): SqliteIDBRequest<number> {
    this._checkReady()
    const range = normalizeQueryRange(key, false)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.countIndex(conn, this._indexMeta, range)
    )
  }

  openCursor(
    rangeArg?: unknown,
    direction?: IDBCursorDirection
  ): SqliteIDBRequest<SqliteIDBCursorWithValue | null> {
    this._checkReady()
    const range = normalizeQueryRange(rangeArg, false)
    const dir = validateDirection(direction)
    const request = new SqliteIDBRequest<SqliteIDBCursorWithValue | null>()
    request._source = this
    request._transaction = this.transaction
    const cursor = new SqliteIDBCursorWithValue(this, range, dir, request, false)
    return this.transaction._execRequest(
      this,
      (conn) => cursor._iterate(conn) as SqliteIDBCursorWithValue | null,
      { request }
    )
  }

  openKeyCursor(
    rangeArg?: unknown,
    direction?: IDBCursorDirection
  ): SqliteIDBRequest<SqliteIDBCursor | null> {
    this._checkReady()
    const range = normalizeQueryRange(rangeArg, false)
    const dir = validateDirection(direction)
    const request = new SqliteIDBRequest<SqliteIDBCursor | null>()
    request._source = this
    request._transaction = this.transaction
    const cursor = new SqliteIDBCursor(this, range, dir, request, true)
    return this.transaction._execRequest(this, (conn) => cursor._iterate(conn), { request })
  }

  get [Symbol.toStringTag](): string {
    return "IDBIndex"
  }
}

export class SqliteIDBObjectStore implements CursorSourceLike {
  readonly _isIndex = false
  readonly _storeMeta: ObjectStoreMeta
  readonly transaction: StoreTransactionLike
  private readonly _indexesCache = new Map<string, SqliteIDBIndex>()

  constructor(transaction: StoreTransactionLike, storeMeta: ObjectStoreMeta) {
    this.transaction = transaction
    this._storeMeta = storeMeta
  }

  get name(): string {
    return this._storeMeta.name
  }

  set name(newName: string) {
    const tx = this.transaction
    tx._assertVersionChange()
    tx._requireActive()
    if (tx._isStoreDeleted(this._storeMeta.id)) {
      throw new InvalidStateError("This object store has been deleted.")
    }
    const next = String(newName)
    if (next === this._storeMeta.name) return
    if (tx._dbMeta.stores.has(next)) {
      throw new ConstraintError(`An object store named "${next}" already exists.`)
    }
    const oldName = this._storeMeta.name
    tx._renameStoreInScope(oldName, next)
    tx._execRequest(
      null,
      (conn) => {
        tx._engine.renameObjectStore(conn, tx._dbMeta, this._storeMeta, next)
        return undefined
      },
      { mutating: true, storeName: next }
    )
  }

  get keyPath(): string | string[] | null {
    if (this._storeMeta.keyPath === null) return null
    return Array.isArray(this._storeMeta.keyPath)
      ? [...this._storeMeta.keyPath]
      : this._storeMeta.keyPath
  }

  get indexNames(): SqliteDOMStringList {
    return new SqliteDOMStringList(...Array.from(this._storeMeta.indexes.keys()).sort())
  }

  get autoIncrement(): boolean {
    return this._storeMeta.autoIncrement
  }

  private _checkReady(write = false): void {
    if (this.transaction._isStoreDeleted(this._storeMeta.id)) {
      throw new InvalidStateError("This object store has been deleted.")
    }
    this.transaction._requireActive()
    if (write && this.transaction.mode === "readonly") {
      throw new ReadOnlyError()
    }
  }

  private _writeRecord(
    value: unknown,
    keyArg: unknown,
    noOverwrite: boolean
  ): SqliteIDBRequest<IdbValidKey> {
    this._checkReady(true)
    const storeMeta = this._storeMeta
    const tx = this.transaction

    // Validate key rules synchronously per W3C IndexedDB §4.6
    let explicitKey: IdbValidKey | undefined
    if (storeMeta.keyPath !== null) {
      if (keyArg !== undefined) {
        throw new DataError(
          "The object store uses in-line keys and the key parameter was provided."
        )
      }
    } else {
      if (keyArg !== undefined) {
        explicitKey = valueToKey(keyArg)
      } else if (!storeMeta.autoIncrement) {
        throw new DataError(
          "The object store uses out-of-line keys and has no key generator and the key parameter was not provided."
        )
      }
    }

    // Clone & validate value synchronously at call time (throws DataCloneError immediately)
    const prepared = prepareValueForStorage(value, {
      binaryRoot: tx._engine.binaryWriteRoot,
      allowMemoryHostObjects: tx._engine.mode === "memory",
    })

    // Validate inline key synchronously per W3C spec (throws DataError synchronously before queuing!)
    if (storeMeta.keyPath !== null) {
      const extracted = extractKey(storeMeta.keyPath, prepared.snapshotValue, false)
      if (!extracted.found) {
        if (!storeMeta.autoIncrement) {
          throw new DataError("Evaluating the object store's key path did not yield a value.")
        }
        if (
          typeof storeMeta.keyPath !== "string" ||
          !canInjectKey(storeMeta.keyPath, prepared.snapshotValue)
        ) {
          throw new DataError("A generated key could not be injected into the value.")
        }
      }
    }

    if (!prepared.needsAsync) {
      return tx._execRequest<IdbValidKey>(
        this,
        (conn) => {
          const encoded = prepared.encodeSync(tx._engine.binaryWriteRoot)
          return tx._engine.storeRecord(
            conn,
            storeMeta,
            prepared,
            encoded,
            explicitKey,
            noOverwrite
          )
        },
        { mutating: true, storeName: storeMeta.name }
      )
    }

    return tx._execRequest<IdbValidKey>(
      this,
      (conn, staged) =>
        tx._engine.storeRecord(
          conn,
          storeMeta,
          prepared,
          staged as { codec: number; bytes: Uint8Array },
          explicitKey,
          noOverwrite
        ),
      {
        mutating: true,
        storeName: storeMeta.name,
        preStage: () => prepared.encodeAsync(tx._engine.binaryWriteRoot),
      }
    )
  }

  put(value: unknown, key?: unknown): SqliteIDBRequest<IdbValidKey> {
    if (arguments.length === 0)
      throw new TypeError("IDBObjectStore.put requires at least 1 argument.")
    return this._writeRecord(value, key, false)
  }

  add(value: unknown, key?: unknown): SqliteIDBRequest<IdbValidKey> {
    if (arguments.length === 0)
      throw new TypeError("IDBObjectStore.add requires at least 1 argument.")
    return this._writeRecord(value, key, true)
  }

  delete(key: unknown): SqliteIDBRequest<undefined> {
    if (arguments.length === 0) throw new TypeError("IDBObjectStore.delete requires 1 argument.")
    this._checkReady(true)
    const range = normalizeQueryRange(key, true)!
    return this.transaction._execRequest<undefined>(
      this,
      (conn) => {
        this.transaction._engine.deleteStoreRange(conn, this._storeMeta, range)
        return undefined
      },
      { mutating: true, storeName: this._storeMeta.name }
    )
  }

  clear(): SqliteIDBRequest<undefined> {
    this._checkReady(true)
    return this.transaction._execRequest<undefined>(
      this,
      (conn) => {
        this.transaction._engine.clearStore(conn, this._storeMeta)
        return undefined
      },
      { mutating: true, storeName: this._storeMeta.name }
    )
  }

  get(key: unknown): SqliteIDBRequest<unknown> {
    if (arguments.length === 0) throw new TypeError("IDBObjectStore.get requires 1 argument.")
    this._checkReady(false)
    const range = normalizeQueryRange(key, true)!
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getStoreValue(conn, this._storeMeta, range)
    )
  }

  getKey(key: unknown): SqliteIDBRequest<IdbValidKey | undefined> {
    if (arguments.length === 0) throw new TypeError("IDBObjectStore.getKey requires 1 argument.")
    this._checkReady(false)
    const range = normalizeQueryRange(key, true)!
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getStoreKey(conn, this._storeMeta, range)
    )
  }

  getAll(queryOrOptions?: unknown, count?: number): SqliteIDBRequest<unknown[]> {
    this._checkReady(false)
    const opts = parseGetAllArgs(queryOrOptions, count)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getAllStoreValues(
        conn,
        this._storeMeta,
        opts.range,
        opts.count,
        opts.direction
      )
    )
  }

  getAllKeys(queryOrOptions?: unknown, count?: number): SqliteIDBRequest<IdbValidKey[]> {
    this._checkReady(false)
    const opts = parseGetAllArgs(queryOrOptions, count)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.getAllStoreKeys(
        conn,
        this._storeMeta,
        opts.range,
        opts.count,
        opts.direction
      )
    )
  }

  getAllRecords(options?: unknown): SqliteIDBRequest<SqliteIDBRecord[]> {
    this._checkReady(false)
    const opts = parseGetAllArgs(options)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine
        .getAllStoreRecords(conn, this._storeMeta, opts.range, opts.count, opts.direction)
        .map((r) => new SqliteIDBRecord(r.key, r.primaryKey, r.value))
    )
  }

  count(key?: unknown): SqliteIDBRequest<number> {
    this._checkReady(false)
    const range = normalizeQueryRange(key, false)
    return this.transaction._execRequest(this, (conn) =>
      this.transaction._engine.countStore(conn, this._storeMeta, range)
    )
  }

  openCursor(
    rangeArg?: unknown,
    direction?: IDBCursorDirection
  ): SqliteIDBRequest<SqliteIDBCursorWithValue | null> {
    this._checkReady(false)
    const range = normalizeQueryRange(rangeArg, false)
    const dir = validateDirection(direction)
    const request = new SqliteIDBRequest<SqliteIDBCursorWithValue | null>()
    request._source = this
    request._transaction = this.transaction
    const cursor = new SqliteIDBCursorWithValue(this, range, dir, request, false)
    return this.transaction._execRequest(
      this,
      (conn) => cursor._iterate(conn) as SqliteIDBCursorWithValue | null,
      { request }
    )
  }

  openKeyCursor(
    rangeArg?: unknown,
    direction?: IDBCursorDirection
  ): SqliteIDBRequest<SqliteIDBCursor | null> {
    this._checkReady(false)
    const range = normalizeQueryRange(rangeArg, false)
    const dir = validateDirection(direction)
    const request = new SqliteIDBRequest<SqliteIDBCursor | null>()
    request._source = this
    request._transaction = this.transaction
    const cursor = new SqliteIDBCursor(this, range, dir, request, true)
    return this.transaction._execRequest(this, (conn) => cursor._iterate(conn), { request })
  }

  createIndex(
    name: string,
    keyPath: string | string[],
    options: IDBIndexParameters = {}
  ): SqliteIDBIndex {
    if (arguments.length < 2) {
      throw new TypeError("IDBObjectStore.createIndex requires at least 2 arguments.")
    }
    const tx = this.transaction
    tx._assertVersionChange()
    if (tx._isStoreDeleted(this._storeMeta.id)) {
      throw new InvalidStateError("This object store has been deleted.")
    }
    tx._requireActive()
    const indexName = String(name)
    if (this._storeMeta.indexes.has(indexName)) {
      throw new ConstraintError(`An index named "${indexName}" already exists.`)
    }
    const validatedKeyPath = validateKeyPath(keyPath)
    const multiEntry = Boolean(options.multiEntry)
    const unique = Boolean(options.unique)
    if (multiEntry && Array.isArray(validatedKeyPath)) {
      throw new InvalidAccessError("multiEntry cannot be true when keyPath is an array.")
    }
    // Create the index synchronously inside the active versionchange SQLite transaction
    // so subsequent operations in onupgradeneeded immediately see it and any
    // unique backfill ConstraintError aborts the versionchange cleanly.
    const idxMeta = tx._engine.createIndex(
      (
        tx as unknown as { _ensureConn(): import("./sqlite-backend").ManagedConnection }
      )._ensureConn(),
      this._storeMeta,
      indexName,
      validatedKeyPath,
      unique,
      multiEntry
    )
    const index = new SqliteIDBIndex(this, idxMeta)
    this._indexesCache.set(indexName, index)
    return index
  }

  index(name: string): SqliteIDBIndex {
    if (arguments.length === 0) throw new TypeError("IDBObjectStore.index requires 1 argument.")
    if (this.transaction._isStoreDeleted(this._storeMeta.id)) {
      throw new InvalidStateError("This object store has been deleted.")
    }
    if (this.transaction._state === "finished") {
      throw new InvalidStateError("The transaction has finished.")
    }
    const indexName = String(name)
    const cached = this._indexesCache.get(indexName)
    if (cached && !this.transaction._isIndexDeleted(cached._indexMeta.id)) {
      return cached
    }
    const idxMeta = this._storeMeta.indexes.get(indexName)
    if (!idxMeta) {
      throw new NotFoundError(`No index named "${indexName}" found.`)
    }
    const index = new SqliteIDBIndex(this, idxMeta)
    this._indexesCache.set(indexName, index)
    return index
  }

  deleteIndex(name: string): void {
    if (arguments.length === 0)
      throw new TypeError("IDBObjectStore.deleteIndex requires 1 argument.")
    const tx = this.transaction
    tx._assertVersionChange()
    if (tx._isStoreDeleted(this._storeMeta.id)) {
      throw new InvalidStateError("This object store has been deleted.")
    }
    tx._requireActive()
    const indexName = String(name)
    const idxMeta = this._storeMeta.indexes.get(indexName)
    if (!idxMeta) {
      throw new NotFoundError(`No index named "${indexName}" found.`)
    }
    tx._markIndexDeleted(idxMeta.id)
    this._indexesCache.delete(indexName)
    tx._engine.deleteIndex(
      (
        tx as unknown as { _ensureConn(): import("./sqlite-backend").ManagedConnection }
      )._ensureConn(),
      this._storeMeta,
      indexName
    )
  }

  get [Symbol.toStringTag](): string {
    return "IDBObjectStore"
  }
}
