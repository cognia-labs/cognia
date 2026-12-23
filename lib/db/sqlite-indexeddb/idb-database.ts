/**
 * W3C IDBDatabase implementation + per-database transaction coordinator.
 */
import {
  ConstraintError,
  InvalidAccessError,
  InvalidStateError,
  NotFoundError,
  SqliteDOMStringList,
  SqliteEvent,
  SqliteEventTarget,
} from "./errors"
import type { SqliteIDBObjectStore } from "./idb-store-index"
import { SqliteIDBTransaction, type TransactionDbHost } from "./idb-transaction"
import { isValidKeyPath, validateKeyPath } from "./key-codec"
import { queueTask } from "./scheduling"
import type { DatabaseMeta, SqliteDbEngine } from "./sqlite-backend"

const VALID_MODES: ReadonlySet<string> = new Set(["readonly", "readwrite"])
const VALID_DURABILITIES: ReadonlySet<string> = new Set(["default", "strict", "relaxed"])
const MAX_CONCURRENT_READERS = 32

function scopesOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const name of small) {
    if (large.has(name)) return true
  }
  return false
}

export type CommittedStoresListener = (dbName: string, stores: ReadonlySet<string>) => void

/**
 * Coordinates all open `SqliteIDBDatabase` connections and transaction queues
 * for one logical IndexedDB database.
 */
export class DatabaseCoordinator {
  readonly name: string
  readonly engine: SqliteDbEngine
  readonly strictDeactivation: boolean
  readonly onCommittedStores: () => ReadonlySet<CommittedStoresListener>

  dbMeta: DatabaseMeta
  readonly connections = new Set<SqliteIDBDatabase>()
  readonly transactions: SqliteIDBTransaction[] = []
  private readonly closeWaiters: Array<() => void> = []
  private scheduled = false

  constructor(
    name: string,
    engine: SqliteDbEngine,
    dbMeta: DatabaseMeta,
    strictDeactivation: boolean,
    onCommittedStores: () => ReadonlySet<CommittedStoresListener>
  ) {
    this.name = name
    this.engine = engine
    this.dbMeta = dbMeta
    this.strictDeactivation = strictDeactivation
    this.onCommittedStores = onCommittedStores
  }

  refreshDbMeta(): void {
    const fresh = this.engine.getDatabaseMeta(this.name)
    if (fresh) this.dbMeta = fresh
  }

  enqueueTransaction(tx: SqliteIDBTransaction): void {
    this.transactions.push(tx)
    this.scheduleTransactions()
  }

  scheduleTransactions(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueTask(() => {
      this.scheduled = false
      this.drainTransactions()
    })
  }

  private drainTransactions(): void {
    const running = this.transactions.filter((tx) => tx._started && tx._state !== "finished")
    const waiting = this.transactions.filter((tx) => !tx._started && tx._state !== "finished")

    // A pump may fire an event. As in a browser, each event gets a task of its
    // own, so its microtasks run before the next one: Dexie follows an `await`
    // to its transaction by counting them, and loses it otherwise.
    let pumped = false
    const pump = (tx: SqliteIDBTransaction) => {
      if (pumped) {
        queueTask(() => tx._pump())
        return
      }
      pumped = true
      tx._pump()
    }

    // Wake the disjoint-scope readwrite transactions that yielded to the holder
    // of the SQLite writer lock.
    if (!this.hasActiveWriterLock(null)) {
      for (const tx of running) {
        if (tx._awaitingWriter) pump(tx)
      }
    }

    for (let i = 0; i < waiting.length; i += 1) {
      const candidate = waiting[i]
      if (!this.canStart(candidate, running, waiting, i)) continue
      running.push(candidate)
      candidate._start()
      pump(candidate)
    }
  }

  hasActiveWriterLock(except: SqliteIDBTransaction | null): boolean {
    return this.transactions.some(
      (tx) => tx !== except && tx._state !== "finished" && tx._holdsWriterLock
    )
  }

  private canStart(
    candidate: SqliteIDBTransaction,
    running: SqliteIDBTransaction[],
    waiting: SqliteIDBTransaction[],
    waitingIndex: number
  ): boolean {
    const isMemory = this.engine.mode === "memory"

    // Versionchange runs completely exclusively.
    if (candidate.mode === "versionchange") {
      return running.length === 0 && waitingIndex === 0
    }
    if (running.some((tx) => tx.mode === "versionchange")) return false

    // W3C scope exclusion: overlapping readwrite/readonly transactions cannot run concurrently.
    if (candidate.mode === "readwrite") {
      // Disjoint-scope readwrite transactions MAY run concurrently (SQLite writer
      // lock is acquired lazily on first mutating request, so read-only keep-alive
      // loops like `lib/locks/named-lock.ts` never deadlock other stores!).
      if (running.some((tx) => scopesOverlap(tx._scope, candidate._scope))) return false
      if (isMemory && this.hasActiveWriterLock(null)) return false
    } else {
      // readonly
      if (isMemory && this.hasActiveWriterLock(null)) return false
      if (!isMemory && this.engine.activeReaderCount() >= MAX_CONCURRENT_READERS) return false
      if (
        running.some((tx) => tx.mode !== "readonly" && scopesOverlap(tx._scope, candidate._scope))
      ) {
        return false
      }
    }

    // W3C FIFO fairness: cannot overtake an earlier waiting transaction with overlapping scope
    // (unless both are readonly).
    for (let j = 0; j < waitingIndex; j += 1) {
      const earlier = waiting[j]
      if (earlier._started || earlier._state === "finished") continue
      if (candidate.mode === "readonly" && earlier.mode === "readonly") continue
      if (earlier.mode === "versionchange" || scopesOverlap(earlier._scope, candidate._scope)) {
        return false
      }
    }

    return true
  }

  onTransactionFinished(
    tx: SqliteIDBTransaction,
    committedStores: ReadonlySet<string> | null
  ): void {
    const idx = this.transactions.indexOf(tx)
    if (idx !== -1) this.transactions.splice(idx, 1)

    if (committedStores && committedStores.size > 0) {
      for (const listener of this.onCommittedStores()) {
        try {
          listener(this.name, committedStores)
        } catch {
          // Observer errors must never disrupt transaction completion.
        }
      }
    }

    this.notifyIfIdle()
    this.scheduleTransactions()
  }

  onConnectionClosed(conn: SqliteIDBDatabase): void {
    this.connections.delete(conn)
    this.notifyIfIdle()
  }

  hasOpenConnections(except?: SqliteIDBDatabase): boolean {
    for (const conn of this.connections) {
      if (conn !== except && !conn._closePending && !conn._closed) return true
    }
    return false
  }

  hasActiveConnectionsOrTransactions(except?: SqliteIDBDatabase): boolean {
    for (const conn of this.connections) {
      if (conn !== except && !conn._closed) return true
    }
    return this.transactions.some((tx) => tx._state !== "finished")
  }

  waitForConnectionsToClose(except?: SqliteIDBDatabase): Promise<void> {
    if (!this.hasActiveConnectionsOrTransactions(except)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const check = () => {
        if (!this.hasActiveConnectionsOrTransactions(except)) {
          resolve()
        } else {
          this.closeWaiters.push(check)
        }
      }
      this.closeWaiters.push(check)
    })
  }

  private notifyIfIdle(): void {
    // Finish closing connections that had `_closePending` once their own transactions drain.
    for (const conn of [...this.connections]) {
      if (conn._closePending && !conn._closed) {
        const hasOwnTx = this.transactions.some(
          (tx) => (tx.db as unknown) === conn && tx._state !== "finished"
        )
        if (!hasOwnTx) {
          conn._finalizeClose()
        }
      }
    }
    if (this.closeWaiters.length > 0) {
      const waiters = this.closeWaiters.splice(0)
      for (const fn of waiters) fn()
    }
  }
}

export class SqliteIDBDatabase extends SqliteEventTarget implements TransactionDbHost {
  readonly _coordinator: DatabaseCoordinator
  readonly _engine: SqliteDbEngine
  readonly _strictDeactivation: boolean

  _closePending = false
  _closed = false
  _upgradeTransaction: SqliteIDBTransaction | null = null

  onabort: ((event: SqliteEvent) => void) | null = null
  onclose: ((event: SqliteEvent) => void) | null = null
  onerror: ((event: SqliteEvent) => void) | null = null
  onversionchange: ((event: SqliteEvent) => void) | null = null

  constructor(coordinator: DatabaseCoordinator) {
    super()
    this._coordinator = coordinator
    this._engine = coordinator.engine
    this._strictDeactivation = coordinator.strictDeactivation
    coordinator.connections.add(this)
  }

  get _dbMeta(): DatabaseMeta {
    return this._coordinator.dbMeta
  }

  get name(): string {
    return this._coordinator.name
  }

  get version(): number {
    return this._coordinator.dbMeta.version
  }

  get objectStoreNames(): SqliteDOMStringList {
    return new SqliteDOMStringList(...Array.from(this._coordinator.dbMeta.stores.keys()).sort())
  }

  _hasActiveWriterLock(except: SqliteIDBTransaction): boolean {
    return this._coordinator.hasActiveWriterLock(except)
  }

  _onTransactionFinished(
    tx: SqliteIDBTransaction,
    committedStores: ReadonlySet<string> | null
  ): void {
    if (tx === this._upgradeTransaction) {
      this._upgradeTransaction = null
    }
    this._coordinator.onTransactionFinished(tx, committedStores)
  }

  createObjectStore(name: string, options: IDBObjectStoreParameters = {}): SqliteIDBObjectStore {
    if (arguments.length === 0) {
      throw new TypeError("IDBDatabase.createObjectStore requires at least 1 argument.")
    }
    const tx = this._upgradeTransaction
    if (!tx) {
      throw new InvalidStateError(
        "createObjectStore() can only be called during a versionchange transaction."
      )
    }
    tx._requireActive()
    const storeName = String(name)
    if (this._dbMeta.stores.has(storeName)) {
      throw new ConstraintError(`An object store named "${storeName}" already exists.`)
    }
    let keyPath: string | string[] | null = null
    if (options.keyPath !== undefined && options.keyPath !== null) {
      keyPath = validateKeyPath(options.keyPath)
    }
    const autoIncrement = Boolean(options.autoIncrement)
    if (autoIncrement && (keyPath === "" || Array.isArray(keyPath))) {
      throw new InvalidAccessError(
        "autoIncrement cannot be true when keyPath is empty string or an array."
      )
    }
    if (keyPath !== null && !isValidKeyPath(keyPath)) {
      throw new DOMException("Invalid keyPath.", "SyntaxError")
    }

    const conn = tx._ensureConn()
    this._engine.createObjectStore(conn, this._dbMeta, storeName, keyPath, autoIncrement)
    tx._scope.add(storeName)
    return tx.objectStore(storeName)
  }

  deleteObjectStore(name: string): void {
    if (arguments.length === 0) {
      throw new TypeError("IDBDatabase.deleteObjectStore requires 1 argument.")
    }
    const tx = this._upgradeTransaction
    if (!tx) {
      throw new InvalidStateError(
        "deleteObjectStore() can only be called during a versionchange transaction."
      )
    }
    tx._requireActive()
    const storeName = String(name)
    const storeMeta = this._dbMeta.stores.get(storeName)
    if (!storeMeta) {
      throw new NotFoundError(`No object store named "${storeName}" exists.`)
    }
    const conn = tx._ensureConn()
    tx._markStoreDeleted(storeMeta.id, storeName)
    this._engine.deleteObjectStore(conn, this._dbMeta, storeName)
  }

  transaction(
    storeNames: string | Iterable<string>,
    mode: IDBTransactionMode = "readonly",
    options?: IDBTransactionOptions
  ): SqliteIDBTransaction {
    if (arguments.length === 0) {
      throw new TypeError("IDBDatabase.transaction requires at least 1 argument.")
    }
    if (this._upgradeTransaction) {
      throw new InvalidStateError("A versionchange transaction is running.")
    }
    if (this._closePending || this._closed) {
      throw new InvalidStateError("The database connection is closing.")
    }
    if (!VALID_MODES.has(mode)) {
      throw new TypeError(`Invalid transaction mode "${String(mode)}".`)
    }
    const durability: IDBTransactionDurability = options?.durability ?? "default"
    if (!VALID_DURABILITIES.has(durability)) {
      throw new TypeError(`Invalid transaction durability "${String(durability)}".`)
    }

    const list =
      typeof storeNames === "string" ? [storeNames] : Array.from(storeNames, (s) => String(s))
    if (list.length === 0) {
      throw new InvalidAccessError("The storeNames parameter was empty.")
    }
    for (const name of list) {
      if (!this._dbMeta.stores.has(name)) {
        throw new NotFoundError(`One of the specified object stores ("${name}") was not found.`)
      }
    }

    const tx = new SqliteIDBTransaction(list, mode, durability, this)
    this._coordinator.enqueueTransaction(tx)
    return tx
  }

  close(): void {
    if (this._closed || this._closePending) return
    this._closePending = true
    const hasOwnTx = this._coordinator.transactions.some(
      (tx) => (tx.db as unknown) === this && tx._state !== "finished"
    )
    if (!hasOwnTx) {
      this._finalizeClose()
    }
  }

  _finalizeClose(): void {
    if (this._closed) return
    this._closed = true
    this._coordinator.onConnectionClosed(this)
  }

  /** Force-close the connection (fires `close` event per W3C spec). */
  _forceClose(): void {
    if (this._closed) return
    this._closePending = true
    for (const tx of [...this._coordinator.transactions]) {
      if ((tx.db as unknown) === this && tx._state !== "finished") {
        tx._abortWithError(null)
      }
    }
    this._finalizeClose()
    queueTask(() => {
      this.dispatchEvent(new SqliteEvent("close"))
    })
  }

  get [Symbol.toStringTag](): string {
    return "IDBDatabase"
  }
}
