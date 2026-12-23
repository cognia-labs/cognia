/**
 * W3C IDBTransaction backed directly by SQLite WAL transactions + per-request
 * `SAVEPOINT`s and an async-capable FIFO request queue.
 *
 * Key guarantees:
 * - Each `readonly` transaction borrows a WAL reader connection and immediately
 *   pins its MVCC snapshot (`BEGIN DEFERRED; SELECT 1`).
 * - Each `readwrite` / `versionchange` transaction owns the DB's Writer
 *   connection (`BEGIN IMMEDIATE`).
 * - Individual mutating requests run inside `SAVEPOINT sp_req`, so a failed
 *   `add`/`put` whose error event calls `event.preventDefault()` rolls back
 *   ONLY that request while the rest of the transaction commits atomically.
 * - Async Blob staging (`await blob.arrayBuffer()` + `writeBinaryAsync`) runs
 *   inside the FIFO request loop off the event loop, keeping auto-commit paused
 *   until all queued requests complete — eliminating `Atomics.wait` and
 *   `BinaryPrefetcher`.
 */
import {
  AbortError,
  InvalidStateError,
  NotFoundError,
  SqliteDOMStringList,
  SqliteEvent,
  SqliteEventTarget,
  toDomException,
  TransactionInactiveError,
} from "./errors"
import { SqliteIDBRequest } from "./idb-request"
import { SqliteIDBObjectStore, type StoreTransactionLike } from "./idb-store-index"
import { queueTask } from "./scheduling"
import type { DatabaseMeta, ManagedConnection, SqliteDbEngine } from "./sqlite-backend"

export type TransactionState = "active" | "inactive" | "committing" | "finished"

interface QueuedRequest {
  request: SqliteIDBRequest<unknown>
  operation: (conn: ManagedConnection, staged?: unknown) => unknown
  mutating: boolean
  storeName?: string
  preStage?: () => Promise<unknown>
}

export interface TransactionDbHost {
  readonly name: string
  readonly _dbMeta: DatabaseMeta
  readonly _engine: SqliteDbEngine
  readonly _strictDeactivation: boolean
  _hasActiveWriterLock(except: SqliteIDBTransaction): boolean
  _onTransactionFinished(
    tx: SqliteIDBTransaction,
    committedStores: ReadonlySet<string> | null
  ): void
}

export let globalStrictTransactionDeactivation = false

export function setGlobalStrictTransactionDeactivation(enabled: boolean): void {
  globalStrictTransactionDeactivation = enabled
}

export class SqliteIDBTransaction extends SqliteEventTarget implements StoreTransactionLike {
  readonly mode: IDBTransactionMode
  readonly durability: IDBTransactionDurability
  readonly db: TransactionDbHost
  readonly _dbMeta: DatabaseMeta
  readonly _engine: SqliteDbEngine

  _scope: Set<string>
  _state: TransactionState = "active"
  _started = false
  /** Yielded its first write to the transaction that holds the SQLite writer lock. */
  _awaitingWriter = false
  _conn: ManagedConnection | null = null
  _openRequest: { _transaction: unknown; _result: unknown } | null = null
  error: DOMException | null = null

  onabort: ((event: SqliteEvent) => void) | null = null
  oncomplete: ((event: SqliteEvent) => void) | null = null
  onerror: ((event: SqliteEvent) => void) | null = null

  private readonly _objectStoresCache = new Map<string, SqliteIDBObjectStore>()
  private readonly _deletedStores = new Set<number>()
  private readonly _deletedIndexes = new Set<number>()
  private readonly _mutatedStores = new Set<string>()
  private readonly _requests: QueuedRequest[] = []
  private _processing = false
  private _hadWrite = false
  private _touchedAutoInc = false
  private _staging = false

  constructor(
    storeNames: string[],
    mode: IDBTransactionMode,
    durability: IDBTransactionDurability,
    db: TransactionDbHost
  ) {
    super()
    this._scope = new Set(storeNames)
    this.mode = mode
    this.durability = durability
    this.db = db
    this._dbMeta = db._dbMeta
    this._engine = db._engine
  }

  get objectStoreNames(): SqliteDOMStringList {
    return new SqliteDOMStringList(...Array.from(this._scope).sort())
  }

  _requireActive(): void {
    if (this._state !== "active") {
      throw new TransactionInactiveError()
    }
  }

  _assertVersionChange(): void {
    if (this.mode !== "versionchange") {
      throw new InvalidStateError(
        "This operation is only allowed inside a versionchange transaction."
      )
    }
  }

  _isStoreDeleted(storeId: number): boolean {
    return this._deletedStores.has(storeId)
  }

  _markStoreDeleted(storeId: number, name: string): void {
    this._deletedStores.add(storeId)
    this._scope.delete(name)
    this._objectStoresCache.delete(name)
  }

  _isIndexDeleted(indexId: number): boolean {
    return this._deletedIndexes.has(indexId)
  }

  _markIndexDeleted(indexId: number): void {
    this._deletedIndexes.add(indexId)
  }

  _renameStoreInScope(oldName: string, newName: string): void {
    if (this._scope.has(oldName)) {
      this._scope.delete(oldName)
      this._scope.add(newName)
    }
    const cached = this._objectStoresCache.get(oldName)
    if (cached) {
      this._objectStoresCache.delete(oldName)
      this._objectStoresCache.set(newName, cached)
    }
  }

  /** Whether this transaction currently owns the SQLite writer connection (`BEGIN IMMEDIATE`). */
  get _holdsWriterLock(): boolean {
    return this.mode !== "readonly" && this._conn !== null
  }

  /** Ensure this transaction owns its SQLite connection and active SQLite transaction. */
  _ensureConn(): ManagedConnection {
    if (this._conn) return this._conn
    if (this.mode === "readonly") {
      this._conn = this._engine.beginRead()
    } else {
      this._conn = this._engine.beginWrite()
    }
    return this._conn
  }

  objectStore(name: string): SqliteIDBObjectStore {
    if (arguments.length === 0) {
      throw new TypeError("IDBTransaction.objectStore requires 1 argument.")
    }
    if (this._state === "finished" || this._state === "committing") {
      throw new InvalidStateError("The transaction has finished.")
    }
    const storeName = String(name)
    const cached = this._objectStoresCache.get(storeName)
    if (cached && !this._deletedStores.has(cached._storeMeta.id)) {
      return cached
    }
    const storeMeta = this._dbMeta.stores.get(storeName)
    if (!this._scope.has(storeName) || !storeMeta) {
      throw new NotFoundError(`No object store named "${storeName}" in this transaction's scope.`)
    }
    const store = new SqliteIDBObjectStore(this, storeMeta)
    this._objectStoresCache.set(storeName, store)
    return store
  }

  _execRequest<T>(
    source: unknown,
    operation: (conn: ManagedConnection, staged?: unknown) => T,
    opts: {
      mutating?: boolean
      storeName?: string
      request?: SqliteIDBRequest<T>
      preStage?: () => Promise<unknown>
    } = {}
  ): SqliteIDBRequest<T> {
    this._requireActive()
    const request = opts.request ?? new SqliteIDBRequest<T>()
    if (!opts.request) {
      request._source = source
      request._transaction = source ? this : null
    }
    this._requests.push({
      request: request as SqliteIDBRequest<unknown>,
      operation: operation as (conn: ManagedConnection, staged?: unknown) => unknown,
      mutating: Boolean(opts.mutating),
      storeName: opts.storeName,
      preStage: opts.preStage,
    })
    return request
  }

  /**
   * Called by the DB coordinator when this transaction is admitted to run; it
   * pumps the queue afterwards.
   * For `readonly` transactions, pins the WAL MVCC snapshot immediately!
   * For `readwrite` transactions, defer `BEGIN IMMEDIATE` until the first
   * mutating request arrives so read-only-so-far `readwrite` transactions (such
   * as `lib/locks/named-lock.ts` keep-alive loops) never block disjoint-scope
   * `readwrite` transactions on other stores in the same database.
   */
  _start(): void {
    if (this._started || this._state === "finished") return
    this._started = true
    if (this.mode === "readonly") {
      try {
        this._ensureConn()
      } catch (error) {
        this._abortWithError(error instanceof DOMException ? error : new AbortError(String(error)))
      }
    }
  }

  private _isFinished(): boolean {
    return this._state === "finished"
  }

  private _isActiveOrInactive(): boolean {
    return this._state === "active" || this._state === "inactive"
  }

  private _mustAwaitWriter(item: QueuedRequest): boolean {
    return (
      item.mutating &&
      this.mode === "readwrite" &&
      !this._conn &&
      this.db._hasActiveWriterLock(this)
    )
  }

  /** Run queued requests up to the first one that fires an event, or commit. */
  _pump(): void {
    if (this._processing || this._isFinished()) return
    this._awaitingWriter = false

    while (!this._isFinished()) {
      let next: QueuedRequest | undefined
      while (this._requests.length > 0) {
        const candidate = this._requests.shift()!
        if (candidate.request._readyState !== "done") {
          next = candidate
          break
        }
      }

      if (!next) {
        this._tryCommit()
        return
      }

      // If this `readwrite` transaction is about to execute its first mutation
      // while another disjoint-scope `readwrite` transaction currently holds
      // the single SQLite writer lock, yield until the writer lock frees.
      if (this._mustAwaitWriter(next)) {
        this._requests.unshift(next)
        this._awaitingWriter = true
        return
      }

      if (next.preStage) {
        this._processing = true
        void this._runAsyncRequest(next)
        return
      }

      const shouldYield = this._runSyncRequest(next, undefined)
      if (this._isFinished()) return
      if (shouldYield) {
        queueTask(() => this._pump())
        return
      }
    }
  }

  private async _runAsyncRequest(item: QueuedRequest): Promise<void> {
    let staged: unknown
    let stageError: unknown = null
    let stageFailed = false
    try {
      // Staging writes side files, so it needs the same ownership as the row.
      this._engine.assertWritable()
      if (!this._staging) {
        this._staging = true
        this._engine.beginStaging()
      }
      staged = await item.preStage!()
    } catch (err) {
      stageFailed = true
      stageError = err
    }
    // The staging promise may settle among the microtasks of another event.
    queueTask(() => {
      this._processing = false
      if (this._isFinished()) return
      if (stageFailed) {
        this._completeRequest(item.request, false, undefined, stageError)
      } else if (this._mustAwaitWriter(item)) {
        // Another transaction began writing during the staging.
        this._requests.unshift({
          ...item,
          preStage: undefined,
          operation: (conn) => item.operation(conn, staged),
        })
        this._awaitingWriter = true
        return
      } else {
        this._runSyncRequest(item, staged)
      }
      if (!this._isFinished()) {
        queueTask(() => this._pump())
      }
    })
  }

  /** Returns true if control should yield to a macrotask before running the next request. */
  private _runSyncRequest(item: QueuedRequest, staged: unknown): boolean {
    const { request, operation, mutating, storeName } = item
    // For read-only requests on a `readwrite` transaction that hasn't written yet,
    // use a short-lived read connection so we do not hold `BEGIN IMMEDIATE`.
    let transientReadConn: ManagedConnection | null = null
    let conn: ManagedConnection | null = null

    let useSavepoint = false
    let succeeded = false
    let result: unknown = undefined
    let caughtError: unknown = null

    try {
      // Opening the connection fails like the request itself: a throw out of
      // here would leave the macrotask and end the process.
      if (!mutating && this.mode === "readwrite" && !this._conn) {
        transientReadConn = this._engine.beginRead()
        conn = transientReadConn
      } else {
        conn = this._ensureConn()
      }
      if (mutating) {
        this._hadWrite = true
        if (storeName) {
          this._mutatedStores.add(storeName)
          const meta = this._dbMeta.stores.get(storeName)
          if (meta?.autoIncrement) this._touchedAutoInc = true
        }
        this._engine.savepoint(conn, "sp_req")
        useSavepoint = true
      }

      result = operation(conn, staged)

      if (useSavepoint) {
        this._engine.releaseSavepoint(conn, "sp_req")
        useSavepoint = false
      }
      succeeded = true
    } catch (error) {
      if (useSavepoint && conn) {
        try {
          this._engine.rollbackToSavepoint(conn, "sp_req")
        } catch {
          // Transaction may already be aborted.
        }
      }
      caughtError = error
    } finally {
      if (transientReadConn) {
        this._engine.endRead(transientReadConn)
      }
    }

    if (!request._source) {
      if (!succeeded && caughtError) {
        this._abortWithError(
          caughtError instanceof DOMException
            ? caughtError
            : new AbortError(
                caughtError instanceof Error ? caughtError.message : String(caughtError)
              )
        )
      }
      return false
    }

    // Fast path for silent batch items (e.g. first N-1 items in Dexie bulkPut):
    // no listener registered on success -> no user JS runs, stay in same task.
    if (succeeded && !request.hasListeners("success") && this._requests.length > 0) {
      request._readyState = "done"
      request._result = result
      request._error = null
      return false
    }

    this._completeRequest(request, succeeded, result, caughtError)
    return true
  }

  private _completeRequest(
    request: SqliteIDBRequest<unknown>,
    succeeded: boolean,
    result: unknown,
    caughtError: unknown
  ): void {
    if (succeeded) {
      request._readyState = "done"
      request._result = result
      request._error = null
      if (this._state === "inactive") this._state = "active"

      const event = new SqliteEvent("success", { bubbles: false, cancelable: false })
      event._eventPath = [this, this.db as unknown as SqliteEventTarget]
      try {
        request.dispatchEvent(event)
      } catch (listenerErr) {
        if (this._isActiveOrInactive()) {
          this._abortWithError(
            listenerErr instanceof DOMException
              ? listenerErr
              : new AbortError(
                  listenerErr instanceof Error ? listenerErr.message : String(listenerErr)
                )
          )
          return
        }
      }
      if (this.db._strictDeactivation || globalStrictTransactionDeactivation) {
        // Deactivate AFTER the current task AND its Promise microtasks drain
        // (matching W3C HTML event-loop + IndexedDB transaction activity rules).
        queueTask(() => {
          if (this._state === "active") this._state = "inactive"
        })
      }
    } else {
      const domErr =
        caughtError instanceof DOMException
          ? caughtError
          : new AbortError(caughtError instanceof Error ? caughtError.message : String(caughtError))
      request._readyState = "done"
      request._result = undefined
      request._error = domErr
      if (this._state === "inactive") this._state = "active"

      const event = new SqliteEvent("error", { bubbles: true, cancelable: true })
      event._eventPath = [this, this.db as unknown as SqliteEventTarget]
      let listenerThrew = false
      try {
        request.dispatchEvent(event)
      } catch {
        listenerThrew = true
      }

      if (listenerThrew) {
        if (this._isActiveOrInactive()) {
          this._abortWithError(new AbortError("Uncaught exception in error event handler."))
          return
        }
      } else if (!event.defaultPrevented) {
        if (this._isActiveOrInactive()) {
          this._abortWithError(domErr)
          return
        }
      } else if (this.db._strictDeactivation || globalStrictTransactionDeactivation) {
        queueTask(() => {
          if (this._state === "active") this._state = "inactive"
        })
      }
    }
  }

  private _tryCommit(): void {
    if (this._state === "finished" || this._processing) return
    if (this._requests.length > 0) {
      this._pump()
      return
    }

    const conn = this._conn
    this._conn = null
    this._state = "finished"

    try {
      if (conn) {
        if (this.mode === "readonly") {
          this._engine.endRead(conn)
        } else {
          // Increment sequence for any readwrite/versionchange commit that wrote or changed schema.
          const shouldBumpSeq = this._hadWrite || this.mode === "versionchange"
          this._engine.commitWrite(shouldBumpSeq)
        }
      }
    } catch (error) {
      if (conn && this.mode !== "readonly") this._rollback()
      this._endStaging()
      this.error = toDomException(error)
      this.db._onTransactionFinished(this, null)
      const abortEv = new SqliteEvent("abort", { bubbles: true, cancelable: false })
      abortEv._eventPath = [this.db as unknown as SqliteEventTarget]
      this.dispatchEvent(abortEv)
      return
    }

    this._endStaging()
    const committedStores = this.mode === "readonly" ? null : this._mutatedStores
    this.db._onTransactionFinished(this, committedStores)
    const completeEv = new SqliteEvent("complete", { bubbles: false, cancelable: false })
    this.dispatchEvent(completeEv)
  }

  commit(): void {
    if (this._state !== "active") {
      throw new InvalidStateError("Transaction is not active.")
    }
    this._state = "committing"
  }

  abort(): void {
    if (this._state === "committing" || this._state === "finished") {
      throw new InvalidStateError("Transaction is already committing or finished.")
    }
    this._abortWithError(null)
  }

  /** The rows that refer to staged side files are committed, or never will be. */
  private _endStaging(): void {
    if (!this._staging) return
    this._staging = false
    this._engine.endStaging()
  }

  private _rollback(): void {
    this._engine.rollbackWrite(this.mode === "versionchange" || this._touchedAutoInc)
  }

  _abortWithError(domError: DOMException | null): void {
    if (this._state === "finished") return
    this._state = "finished"
    if (domError !== null) this.error = domError

    const conn = this._conn
    this._conn = null
    if (conn) {
      if (this.mode === "readonly") {
        this._engine.endRead(conn)
      } else {
        this._rollback()
      }
    }
    this._endStaging()

    // Cancel all remaining pending requests with AbortError.
    const pending = this._requests.splice(0)
    for (const item of pending) {
      const req = item.request
      if (req._readyState !== "done") {
        req._readyState = "done"
        if (req._source) {
          queueTask(() => {
            req._result = undefined
            req._error = new AbortError()
            const ev = new SqliteEvent("error", { bubbles: true, cancelable: true })
            ev._eventPath = [this, this.db as unknown as SqliteEventTarget]
            try {
              req.dispatchEvent(ev)
            } catch {
              // Transaction is already aborted.
            }
          })
        }
      }
    }

    this.db._onTransactionFinished(this, null)

    queueTask(() => {
      const abortEv = new SqliteEvent("abort", { bubbles: true, cancelable: false })
      abortEv._eventPath = [this.db as unknown as SqliteEventTarget]
      this.dispatchEvent(abortEv)

      if (this.mode === "versionchange" && this._openRequest) {
        this._openRequest._transaction = null
        this._openRequest._result = undefined
      }
    })
  }

  get [Symbol.toStringTag](): string {
    return "IDBTransaction"
  }
}
