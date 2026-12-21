/**
 * W3C IDBRequest and IDBOpenDBRequest implementations for `sqlite-indexeddb`.
 */
import { InvalidStateError, SqliteEventTarget, type SqliteEvent } from "./errors"

export type SqliteRequestReadyState = "pending" | "done"

export class SqliteIDBRequest<T = unknown> extends SqliteEventTarget {
  _readyState: SqliteRequestReadyState = "pending"
  _result: T | undefined = undefined
  _error: DOMException | null = null
  _source: unknown = null
  _transaction: unknown = null

  onsuccess: ((event: SqliteEvent) => void) | null = null
  onerror: ((event: SqliteEvent) => void) | null = null

  get readyState(): SqliteRequestReadyState {
    return this._readyState
  }

  get result(): T {
    if (this._readyState === "pending") {
      throw new InvalidStateError("The request has not finished.")
    }
    return this._result as T
  }

  get error(): DOMException | null {
    if (this._readyState === "pending") {
      throw new InvalidStateError("The request has not finished.")
    }
    return this._error
  }

  get source(): unknown {
    return this._source
  }

  get transaction(): unknown {
    return this._transaction
  }

  get [Symbol.toStringTag](): string {
    return "IDBRequest"
  }
}

export class SqliteIDBOpenDBRequest<T = unknown> extends SqliteIDBRequest<T> {
  onblocked: ((event: SqliteEvent) => void) | null = null
  onupgradeneeded: ((event: SqliteEvent) => void) | null = null

  override get [Symbol.toStringTag](): string {
    return "IDBOpenDBRequest"
  }
}
