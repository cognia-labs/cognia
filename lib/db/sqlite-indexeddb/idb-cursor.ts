/**
 * W3C IDBCursor & IDBCursorWithValue backed by keyset-paginated SQLite seeks.
 *
 * - On `readonly` transactions, prefetches chunks of 64 rows to minimize
 *   JS<->SQLite crossings while keeping memory strictly O(64) rows.
 * - On `readwrite` / `versionchange` transactions, performs live `LIMIT 1`
 *   keyset seeks so concurrent mutations (`put`, `delete`, `cursor.update`,
 *   `cursor.delete`) inside the same transaction follow exact W3C semantics.
 */
import {
  DataError,
  InvalidAccessError,
  InvalidStateError,
  ReadOnlyError,
  TransactionInactiveError,
} from "./errors"
import type { SqliteIDBRequest } from "./idb-request"
import {
  cmpKeys,
  encodeIdbKey,
  extractKey,
  type IdbValidKey,
  type SqliteIDBKeyRange,
  valueToKey,
} from "./key-codec"
import type {
  CursorRow,
  IndexMeta,
  ManagedConnection,
  ObjectStoreMeta,
  SqliteDbEngine,
} from "./sqlite-backend"
import { prepareValueForStorage } from "./value-codec"

const READONLY_PREFETCH_SIZE = 64

export interface CursorSourceLike {
  readonly _isIndex: boolean
  readonly _storeMeta: ObjectStoreMeta
  readonly _indexMeta?: IndexMeta
  readonly transaction: CursorTransactionLike
}

export interface CursorTransactionLike {
  readonly mode: IDBTransactionMode
  readonly _state: string
  readonly _engine: SqliteDbEngine
  _requireActive(): void
  _execRequest<T>(
    source: unknown,
    operation: (conn: ManagedConnection, staged?: unknown) => T,
    opts?: {
      mutating?: boolean
      storeName?: string
      request?: SqliteIDBRequest<T>
      preStage?: () => Promise<unknown>
    }
  ): SqliteIDBRequest<T>
}

export class SqliteIDBCursor {
  readonly _source: CursorSourceLike
  readonly _range: SqliteIDBKeyRange | undefined
  readonly _direction: IDBCursorDirection
  readonly _request: SqliteIDBRequest<SqliteIDBCursor | null>
  readonly _keyOnly: boolean

  _gotValue = false
  _key: IdbValidKey | undefined = undefined
  _primaryKey: IdbValidKey | undefined = undefined
  _positionKeyBytes: Uint8Array | undefined = undefined
  _positionPkBytes: Uint8Array | undefined = undefined
  private _prefetchBuffer: CursorRow[] = []

  constructor(
    source: CursorSourceLike,
    range: SqliteIDBKeyRange | undefined,
    direction: IDBCursorDirection,
    request: SqliteIDBRequest<SqliteIDBCursor | null>,
    keyOnly: boolean
  ) {
    this._source = source
    this._range = range
    this._direction = direction
    this._request = request
    this._keyOnly = keyOnly
  }

  get source(): unknown {
    return this._source
  }

  get direction(): IDBCursorDirection {
    return this._direction
  }

  get key(): IdbValidKey | undefined {
    return this._key
  }

  get primaryKey(): IdbValidKey | undefined {
    return this._primaryKey
  }

  get request(): SqliteIDBRequest<SqliteIDBCursor | null> {
    return this._request
  }

  /** Execute one step (or advance by `steps` rows) against SQLite. */
  _iterate(
    conn: ManagedConnection,
    targetKey?: IdbValidKey,
    targetPrimaryKey?: IdbValidKey,
    skipCount = 0
  ): SqliteIDBCursor | null {
    const engine = this._source.transaction._engine
    const isReadOnly = this._source.transaction.mode === "readonly"
    const includeValue = !this._keyOnly

    // Fast path: serve from readonly prefetch buffer when no explicit jump target
    if (
      isReadOnly &&
      targetKey === undefined &&
      targetPrimaryKey === undefined &&
      this._prefetchBuffer.length > skipCount
    ) {
      if (skipCount > 0) this._prefetchBuffer.splice(0, skipCount)
      const nextRow = this._prefetchBuffer.shift()!
      return this._applyRow(nextRow)
    }

    // Clear stale prefetch buffer whenever jumping or refilling
    this._prefetchBuffer.length = 0

    const targetKeyBytes = targetKey !== undefined ? encodeIdbKey(targetKey) : undefined
    const targetPkBytes =
      targetPrimaryKey !== undefined ? encodeIdbKey(targetPrimaryKey) : undefined
    const fetchLimit =
      skipCount > 0
        ? skipCount + (isReadOnly ? READONLY_PREFETCH_SIZE : 1)
        : isReadOnly
          ? READONLY_PREFETCH_SIZE
          : 1

    const rows = this._source._isIndex
      ? engine.seekIndexCursor(
          conn,
          this._source._indexMeta!,
          this._range,
          this._direction,
          this._positionKeyBytes,
          this._positionPkBytes,
          targetKeyBytes,
          targetPkBytes,
          includeValue,
          fetchLimit
        )
      : engine.seekStoreCursor(
          conn,
          this._source._storeMeta,
          this._range,
          this._direction,
          this._positionKeyBytes,
          targetKeyBytes,
          includeValue,
          fetchLimit
        )

    if (rows.length <= skipCount) {
      this._gotValue = false
      this._key = undefined
      this._primaryKey = undefined
      return null
    }

    const chosen = rows[skipCount]
    if (isReadOnly && rows.length > skipCount + 1) {
      this._prefetchBuffer = rows.slice(skipCount + 1)
    }
    return this._applyRow(chosen)
  }

  private _applyRow(row: CursorRow): SqliteIDBCursor {
    this._gotValue = true
    this._key = row.key
    this._primaryKey = row.primaryKey
    this._positionKeyBytes = row.keyBytes
    this._positionPkBytes = row.primaryKeyBytes
    if (!this._keyOnly && this instanceof SqliteIDBCursorWithValue) {
      this._value = row.value
    }
    return this
  }

  private _assertCanContinue(): void {
    const tx = this._source.transaction
    if (tx._state === "finished" || tx._state === "committing") {
      throw new TransactionInactiveError()
    }
    tx._requireActive()
    if (!this._gotValue) {
      throw new InvalidStateError(
        "The cursor is currently being iterated or has iterated past its end."
      )
    }
  }

  continue(key?: unknown): void {
    this._assertCanContinue()
    let targetKey: IdbValidKey | undefined
    if (key !== undefined) {
      targetKey = valueToKey(key)
      const cmp = cmpKeys(targetKey, this._key!)
      const forward = this._direction === "next" || this._direction === "nextunique"
      if (forward && cmp <= 0) {
        throw new DataError("The parameter is less than or equal to this cursor's position.")
      }
      if (!forward && cmp >= 0) {
        throw new DataError("The parameter is greater than or equal to this cursor's position.")
      }
    }
    this._gotValue = false
    this._request._readyState = "pending"
    this._source.transaction._execRequest(
      this._source,
      (conn) => this._iterate(conn, targetKey, undefined, 0),
      { request: this._request }
    )
  }

  continuePrimaryKey(key: unknown, primaryKey: unknown): void {
    if (arguments.length < 2) {
      throw new TypeError("continuePrimaryKey requires 2 arguments.")
    }
    this._assertCanContinue()
    if (!this._source._isIndex) {
      throw new InvalidAccessError("continuePrimaryKey can only be called on an index cursor.")
    }
    if (this._direction !== "next" && this._direction !== "prev") {
      throw new InvalidAccessError("continuePrimaryKey requires direction 'next' or 'prev'.")
    }
    const targetKey = valueToKey(key)
    const targetPk = valueToKey(primaryKey)
    const cmpKey = cmpKeys(targetKey, this._key!)
    const cmpPk = cmpKeys(targetPk, this._primaryKey!)
    if (this._direction === "next") {
      if (cmpKey < 0 || (cmpKey === 0 && cmpPk <= 0)) {
        throw new DataError("Target key/primaryKey must be strictly greater than current position.")
      }
    } else {
      if (cmpKey > 0 || (cmpKey === 0 && cmpPk >= 0)) {
        throw new DataError("Target key/primaryKey must be strictly less than current position.")
      }
    }
    this._gotValue = false
    this._request._readyState = "pending"
    this._source.transaction._execRequest(
      this._source,
      (conn) => this._iterate(conn, targetKey, targetPk, 0),
      { request: this._request }
    )
  }

  advance(count: number): void {
    const n = Number(count)
    if (!Number.isInteger(n) || n <= 0) {
      throw new TypeError("advance() count must be a positive integer.")
    }
    this._assertCanContinue()
    this._gotValue = false
    this._request._readyState = "pending"
    this._source.transaction._execRequest(
      this._source,
      (conn) => this._iterate(conn, undefined, undefined, n - 1),
      { request: this._request }
    )
  }

  update(value: unknown): SqliteIDBRequest<IdbValidKey> {
    if (arguments.length === 0) throw new TypeError("cursor.update requires 1 argument.")
    const tx = this._source.transaction
    tx._requireActive()
    if (tx.mode === "readonly") throw new ReadOnlyError()
    if (!this._gotValue || this._keyOnly) {
      throw new InvalidStateError("Cannot call update() on a key-only or unpositioned cursor.")
    }
    const storeMeta = this._source._storeMeta
    const currentPk = this._primaryKey!
    const prepared = prepareValueForStorage(value, {
      binaryRoot: tx._engine.binaryWriteRoot,
      allowMemoryHostObjects: tx._engine.mode === "memory",
    })

    if (storeMeta.keyPath !== null) {
      const extracted = extractKey(storeMeta.keyPath, prepared.snapshotValue, false)
      if (
        !extracted.found ||
        extracted.key === undefined ||
        cmpKeys(extracted.key, currentPk) !== 0
      ) {
        throw new DataError(
          "The effective object store uses in-line keys and the key path did not match the cursor's primary key."
        )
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
            storeMeta.keyPath === null ? currentPk : undefined,
            false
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
          storeMeta.keyPath === null ? currentPk : undefined,
          false
        ),
      {
        mutating: true,
        storeName: storeMeta.name,
        preStage: () => prepared.encodeAsync(tx._engine.binaryWriteRoot),
      }
    )
  }

  delete(): SqliteIDBRequest<undefined> {
    const tx = this._source.transaction
    tx._requireActive()
    if (tx.mode === "readonly") throw new ReadOnlyError()
    if (!this._gotValue || this._keyOnly) {
      throw new InvalidStateError("Cannot call delete() on a key-only or unpositioned cursor.")
    }
    const storeMeta = this._source._storeMeta
    const currentPkBytes = this._positionPkBytes!
    return tx._execRequest<undefined>(
      this,
      (conn) => {
        conn
          .prepare("DELETE FROM idb_records WHERE object_store_id = ? AND key = ?")
          .run(storeMeta.id, currentPkBytes)
        return undefined
      },
      { mutating: true, storeName: storeMeta.name }
    )
  }

  get [Symbol.toStringTag](): string {
    return "IDBCursor"
  }
}

export class SqliteIDBCursorWithValue extends SqliteIDBCursor {
  _value: unknown = undefined

  get value(): unknown {
    return this._value
  }

  override get [Symbol.toStringTag](): string {
    return "IDBCursorWithValue"
  }
}
