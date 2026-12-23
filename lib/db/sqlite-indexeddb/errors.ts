/**
 * W3C IndexedDB DOMException helpers, DOMStringList, and minimal EventTarget
 * implementation for the `node:sqlite`-backed IndexedDB engine.
 */

export function createDomException(name: string, message?: string): DOMException {
  return new DOMException(message ?? name, name)
}

export class AbortError extends DOMException {
  constructor(message = "The transaction was aborted, so the request cannot be fulfilled.") {
    super(message, "AbortError")
  }
}

export class ConstraintError extends DOMException {
  constructor(
    message = "A mutation operation in a transaction failed because a constraint was not satisfied."
  ) {
    super(message, "ConstraintError")
  }
}

export class DataCloneError extends DOMException {
  constructor(
    message = "The data being stored could not be cloned by the internal structured cloning algorithm."
  ) {
    super(message, "DataCloneError")
  }
}

export class DataError extends DOMException {
  constructor(message = "Data provided to an operation does not meet requirements.") {
    super(message, "DataError")
  }
}

export class InvalidAccessError extends DOMException {
  constructor(message = "An invalid operation was performed on an object.") {
    super(message, "InvalidAccessError")
  }
}

export class InvalidStateError extends DOMException {
  constructor(
    message = "An operation was called on an object on which it is not allowed or at a time when it is not allowed."
  ) {
    super(message, "InvalidStateError")
  }
}

export class NotFoundError extends DOMException {
  constructor(
    message = "The operation failed because the requested database object could not be found."
  ) {
    super(message, "NotFoundError")
  }
}

export class ReadOnlyError extends DOMException {
  constructor(message = "The mutating operation was attempted in a readonly transaction.") {
    super(message, "ReadOnlyError")
  }
}

export class TransactionInactiveError extends DOMException {
  constructor(
    message = "A request was placed against a transaction which is currently not active, or which is finished."
  ) {
    super(message, "TransactionInactiveError")
  }
}

export class VersionError extends DOMException {
  constructor(
    message = "An attempt was made to open a database using a lower version than the existing version."
  ) {
    super(message, "VersionError")
  }
}

export class UnknownError extends DOMException {
  constructor(message = "The operation failed for reasons unrelated to the database itself.") {
    super(message, "UnknownError")
  }
}

/** Requests and transactions report DOMExceptions only; anything else becomes an AbortError. */
export function toDomException(error: unknown): DOMException {
  if (error instanceof DOMException) return error
  return new AbortError(error instanceof Error ? error.message : String(error))
}

/**
 * DOMStringList-compatible array wrapper matching W3C IndexedDB objectStoreNames / indexNames.
 */
export class SqliteDOMStringList extends Array<string> implements DOMStringList {
  static get [Symbol.species]() {
    return Array
  }

  contains(value: string): boolean {
    return this.includes(value)
  }

  item(index: number): string | null {
    if (index < 0 || index >= this.length) return null
    return this[index] ?? null
  }

  get [Symbol.toStringTag](): string {
    return "DOMStringList"
  }
}

export interface SqliteEventInit {
  bubbles?: boolean
  cancelable?: boolean
}

export class SqliteEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  readonly timeStamp: number = Date.now()
  readonly isTrusted = false
  readonly composed = false

  target: SqliteEventTarget | null = null
  currentTarget: SqliteEventTarget | null = null
  eventPhase = 0
  defaultPrevented = false
  _propagationStopped = false
  _immediatePropagationStopped = false
  _eventPath: SqliteEventTarget[] = []

  constructor(type: string, init: SqliteEventInit = {}) {
    this.type = type
    this.bubbles = Boolean(init.bubbles)
    this.cancelable = Boolean(init.cancelable)
  }

  get srcElement(): SqliteEventTarget | null {
    return this.target
  }

  get cancelBubble(): boolean {
    return this._propagationStopped
  }

  set cancelBubble(value: boolean) {
    if (value) this._propagationStopped = true
  }

  get returnValue(): boolean {
    return !this.defaultPrevented
  }

  set returnValue(value: boolean) {
    if (!value) this.preventDefault()
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true
  }

  stopPropagation(): void {
    this._propagationStopped = true
  }

  stopImmediatePropagation(): void {
    this._propagationStopped = true
    this._immediatePropagationStopped = true
  }

  composedPath(): SqliteEventTarget[] {
    return this.target ? [this.target, ...this._eventPath] : []
  }

  get [Symbol.toStringTag](): string {
    return "Event"
  }
}

export class SqliteIDBVersionChangeEvent extends SqliteEvent {
  readonly oldVersion: number
  readonly newVersion: number | null

  constructor(
    type: string,
    init: {
      oldVersion?: number
      newVersion?: number | null
      bubbles?: boolean
      cancelable?: boolean
    } = {}
  ) {
    super(type, init)
    this.oldVersion = init.oldVersion ?? 0
    this.newVersion = init.newVersion === undefined ? null : init.newVersion
  }

  get [Symbol.toStringTag](): string {
    return "IDBVersionChangeEvent"
  }
}

type RawEventListener = ((event: SqliteEvent) => void) | { handleEvent(event: SqliteEvent): void }

interface ListenerEntry {
  type: string
  callback: RawEventListener
  capture: boolean
  once: boolean
}

function invokeListener(
  callback: RawEventListener,
  target: SqliteEventTarget,
  event: SqliteEvent
): void {
  if (typeof callback === "function") {
    callback.call(target, event)
  } else if (callback && typeof callback.handleEvent === "function") {
    callback.handleEvent(event)
  }
}

/**
 * Minimal W3C EventTarget with capturing, target, bubbling, `once`, and `on*`
 * attribute handlers. Propagates exceptions thrown by listeners when requested
 * by IndexedDB transaction dispatch rules (which abort transactions on uncaught
 * listener throws).
 */
export class SqliteEventTarget {
  private readonly _listeners: ListenerEntry[] = []

  addEventListener(
    type: string,
    callback: RawEventListener | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (!callback) return
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture)
    const once = typeof options === "object" && options !== null ? Boolean(options.once) : false
    const already = this._listeners.some(
      (entry) => entry.type === type && entry.callback === callback && entry.capture === capture
    )
    if (already) return
    this._listeners.push({ type, callback, capture, once })
  }

  removeEventListener(
    type: string,
    callback: RawEventListener | null,
    options?: boolean | EventListenerOptions
  ): void {
    if (!callback) return
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture)
    const idx = this._listeners.findIndex(
      (entry) => entry.type === type && entry.callback === callback && entry.capture === capture
    )
    if (idx !== -1) this._listeners.splice(idx, 1)
  }

  private _invokeOnTarget(event: SqliteEvent, phase: number): void {
    event.currentTarget = this
    event.eventPhase = phase

    // Snapshot listeners so removals/additions during dispatch follow W3C rules.
    const snapshot = this._listeners.filter((entry) => entry.type === event.type)
    const onPropName = `on${event.type}`
    const onHandler = (this as unknown as Record<string, unknown>)[onPropName]

    // Invoke registered listeners for this phase.
    for (const entry of snapshot) {
      if (event._immediatePropagationStopped) break
      if (phase === 1 && !entry.capture) continue
      if (phase === 3 && entry.capture) continue
      if (entry.once) {
        const idx = this._listeners.indexOf(entry)
        if (idx !== -1) this._listeners.splice(idx, 1)
      }
      invokeListener(entry.callback, this, event)
    }

    // Invoke `on<type>` property handler at target or bubble phase.
    if (
      !event._immediatePropagationStopped &&
      (phase === 2 || phase === 3) &&
      typeof onHandler === "function"
    ) {
      ;(onHandler as (ev: SqliteEvent) => void).call(this, event)
    }
  }

  hasListeners(type: string): boolean {
    const onPropName = `on${type}`
    if (typeof (this as unknown as Record<string, unknown>)[onPropName] === "function") return true
    return this._listeners.some((entry) => entry.type === type)
  }

  dispatchEvent(event: SqliteEvent): boolean {
    event.target = this
    const ancestors = event._eventPath

    // 1. Capture phase (root -> parent)
    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      if (event._propagationStopped) break
      ancestors[i]._invokeOnTarget(event, 1)
    }

    // 2. Target phase
    if (!event._propagationStopped) {
      this._invokeOnTarget(event, 2)
    }

    // 3. Bubble phase (parent -> root)
    if (event.bubbles && !event._propagationStopped) {
      for (let i = 0; i < ancestors.length; i += 1) {
        if (event._propagationStopped) break
        ancestors[i]._invokeOnTarget(event, 3)
      }
    }

    event.currentTarget = null
    event.eventPhase = 0
    return !event.defaultPrevented
  }
}
