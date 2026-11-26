/**
 * The storage a scripted Artifact frame gets (ADR-0261 §4).
 *
 * The frame is `sandbox="allow-scripts"` with an opaque origin, so the
 * browser's own `localStorage` and `indexedDB` throw `SecurityError` the
 * moment generated code touches them — and generated code reaches for
 * `localStorage` first. This module gives the frame:
 *
 * - `cognia.storage.get/set/delete/keys`: async, the documented API;
 * - a synchronous `localStorage` that reads and writes the same data;
 * - an in-memory `sessionStorage`, so code that uses it does not crash.
 *
 * The whole data set (at most 1 MiB) arrives with `artifact-storage-init`,
 * before any artifact code runs, so reads are local and synchronous. Every
 * write updates the local copy at once and goes to the host over the
 * dedicated `MessagePort` the init carried; the host is the authority. A
 * write the host refuses is rolled back locally; a write whose outcome is
 * unknown (timeout) is reconciled by reading the key back.
 *
 * Quota is checked here before a write is accepted, with the same function the
 * host uses, so `setItem` can throw `QuotaExceededError` synchronously like the
 * real thing.
 *
 * Bundled into `public/artifact-runtime/artifact-shell.js` through
 * `artifact-shell-entry.ts`; keep it free of non-relative imports.
 */
import {
  STORAGE_LIMITS,
  checkStorageWrite,
  isStorageJson,
  parseStorageResponse,
  storageEntryBytes,
  validateStorageKey,
  type StorageEntry,
  type StorageErrorCode,
  type StorageJson,
  type StorageRequest,
  type StorageResponse,
} from "./storage-protocol"

/** The message that hands the frame its data and its port. */
export interface ArtifactStorageInitMessage {
  type: "artifact-storage-init"
  entries: StorageEntry[]
}

/** The async API artifact code is told to use. */
export interface ArtifactStorageApi {
  get(key: string): Promise<StorageJson | null>
  set(key: string, value: StorageJson): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<string[]>
}

/** The subset of the frame's global scope this module touches. */
export interface ArtifactStorageScope {
  cognia?: unknown
  localStorage?: unknown
  sessionStorage?: unknown
  console: Pick<Console, "error">
  DOMException: typeof DOMException
  setTimeout: typeof setTimeout
  clearTimeout: typeof clearTimeout
}

/** Keep only well-formed `[key, value]` pairs from an untrusted init. */
export function readStorageInitEntries(raw: unknown): StorageEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: StorageEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!Array.isArray(item) || item.length !== 2) continue
    const [key, value] = item as [unknown, unknown]
    if (validateStorageKey(key) || !isStorageJson(value)) continue
    if (seen.has(key as string)) continue
    seen.add(key as string)
    entries.push([key as string, value as StorageJson])
  }
  return entries
}

/** The local copy plus the byte total it costs. */
class EntryCache {
  private readonly values = new Map<string, StorageJson>()
  private bytes = 0

  constructor(entries: readonly StorageEntry[]) {
    for (const [key, value] of entries) this.put(key, value)
  }

  get total(): number {
    return this.bytes
  }

  has(key: string): boolean {
    return this.values.has(key)
  }

  get(key: string): StorageJson | undefined {
    return this.values.get(key)
  }

  keys(): string[] {
    return [...this.values.keys()]
  }

  put(key: string, value: StorageJson): void {
    this.remove(key)
    this.values.set(key, value)
    this.bytes += storageEntryBytes(key, value)
  }

  remove(key: string): void {
    const previous = this.values.get(key)
    if (previous === undefined) return
    this.bytes -= storageEntryBytes(key, previous)
    this.values.delete(key)
  }
}

interface Pending {
  request: StorageRequest
  settle: (response: StorageResponse) => void
  timer?: ReturnType<typeof setTimeout>
}

/**
 * The request pipe to the host: FIFO, at most `maxInFlight` outstanding, every
 * request answered within `timeoutMs` (by the host, or locally with
 * `timeout`).
 */
class RequestPipe {
  private readonly waiting: Pending[] = []
  private readonly inFlight = new Map<string, Pending>()
  private counter = 0
  private closed = false

  constructor(
    private readonly port: MessagePort,
    private readonly scope: ArtifactStorageScope
  ) {
    port.onmessage = (event) => this.receive(event.data)
    port.start?.()
  }

  nextId(): string {
    this.counter += 1
    return `s${this.counter.toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  }

  send(request: StorageRequest): Promise<StorageResponse> {
    return new Promise((settle) => {
      if (this.closed) {
        settle({ requestId: request.requestId, ok: false, error: { code: "scope_revoked" } })
        return
      }
      this.waiting.push({ request, settle })
      this.pump()
    })
  }

  close(): void {
    this.closed = true
    for (const pending of [...this.inFlight.values(), ...this.waiting.splice(0)]) {
      if (pending.timer) this.scope.clearTimeout(pending.timer)
      pending.settle({
        requestId: pending.request.requestId,
        ok: false,
        error: { code: "scope_revoked" },
      })
    }
    this.inFlight.clear()
    try {
      this.port.close()
    } catch {
      // Already closed.
    }
  }

  private pump(): void {
    while (this.inFlight.size < STORAGE_LIMITS.maxInFlight && this.waiting.length > 0) {
      const pending = this.waiting.shift()!
      this.inFlight.set(pending.request.requestId, pending)
      pending.timer = this.scope.setTimeout(() => {
        if (this.inFlight.get(pending.request.requestId) !== pending) return
        this.inFlight.delete(pending.request.requestId)
        pending.settle({
          requestId: pending.request.requestId,
          ok: false,
          error: { code: "timeout" },
        })
        this.pump()
      }, STORAGE_LIMITS.timeoutMs)
      try {
        this.port.postMessage(pending.request)
      } catch {
        this.inFlight.delete(pending.request.requestId)
        this.scope.clearTimeout(pending.timer)
        pending.settle({
          requestId: pending.request.requestId,
          ok: false,
          error: { code: "scope_revoked" },
        })
      }
    }
  }

  private receive(raw: unknown): void {
    const response = parseStorageResponse(raw)
    if (!response) return
    const pending = this.inFlight.get(response.requestId)
    if (!pending) return
    this.inFlight.delete(response.requestId)
    if (pending.timer) this.scope.clearTimeout(pending.timer)
    pending.settle(response)
    this.pump()
  }
}

/** Thrown (or rejected with) when the host has revoked this app's access. */
function revokedError(): Error {
  const error = new Error("Artifact storage is no longer available.")
  error.name = "ScopeRevokedError"
  return error
}

/** Why a write was refused, as the error its caller sees. */
function writeError(scope: ArtifactStorageScope, code: StorageErrorCode): Error {
  if (code === "quota_exceeded") {
    return new scope.DOMException(
      "Artifact storage is full (1 MiB in total, 64 KiB per value).",
      "QuotaExceededError"
    )
  }
  if (code === "scope_revoked") return revokedError()
  return new TypeError(
    "Artifact storage keys are 1-128 bytes and values must be JSON (finite numbers, plain objects)."
  )
}

/**
 * The shared write path behind both APIs. `apply` changes the local copy and
 * returns how to undo it; the host's refusal undoes it unless a later write
 * to the same key has already replaced it.
 */
class StorageCore {
  readonly cache: EntryCache
  private readonly versions = new Map<string, number>()
  private revoked = false

  constructor(
    entries: readonly StorageEntry[],
    private readonly pipe: RequestPipe,
    private readonly scope: ArtifactStorageScope
  ) {
    this.cache = new EntryCache(entries)
  }

  get isRevoked(): boolean {
    return this.revoked
  }

  revoke(): void {
    this.revoked = true
  }

  /** Validate and apply locally; `null` error means accepted and sent. */
  write(
    key: string,
    value: StorageJson | undefined
  ): { error: StorageErrorCode | null; done: Promise<void> } {
    if (this.revoked) return { error: "scope_revoked", done: Promise.resolve() }
    const previous = this.cache.get(key)
    const error =
      value === undefined
        ? validateStorageKey(key)
        : checkStorageWrite(key, value, this.cache.total, previous)
    if (error) return { error, done: Promise.resolve() }

    if (value === undefined) this.cache.remove(key)
    else this.cache.put(key, value)
    const version = (this.versions.get(key) ?? 0) + 1
    this.versions.set(key, version)

    const request: StorageRequest =
      value === undefined
        ? { requestId: this.pipe.nextId(), method: "storage.delete", params: { key } }
        : { requestId: this.pipe.nextId(), method: "storage.set", params: { key, value } }

    const done = this.pipe.send(request).then(async (response) => {
      if (response.ok) return
      const code = response.error.code
      if (code === "scope_revoked") this.revoked = true
      if (this.versions.get(key) !== version) {
        // A later write owns the key now; its own answer decides.
        if (code !== "timeout") throw writeError(this.scope, code)
        return
      }
      if (code === "timeout") {
        // Unknown outcome: the host may or may not have committed it. Read
        // the key back rather than guess.
        await this.reconcile(key, version)
        return
      }
      if (previous === undefined) this.cache.remove(key)
      else this.cache.put(key, previous)
      throw writeError(this.scope, code)
    })
    return { error: null, done }
  }

  private async reconcile(key: string, version: number): Promise<void> {
    const response = await this.pipe.send({
      requestId: this.pipe.nextId(),
      method: "storage.get",
      params: { key },
    })
    if (this.versions.get(key) !== version) return
    if (!response.ok || !response.result) {
      if (!response.ok && response.error.code === "scope_revoked") this.revoked = true
      return
    }
    if (response.result.exists && response.result.value !== null) {
      this.cache.put(key, response.result.value)
    } else if (!response.result.exists) {
      this.cache.remove(key)
    }
  }
}

/** A `Storage`-compatible object that also answers `storage.foo` lookups. */
function createStorageObject(backend: {
  read(key: string): string | null
  keys(): string[]
  write(key: string, value: string | undefined): void
}): Storage {
  const methods = {
    getItem: (key: unknown) => backend.read(String(key)),
    setItem: (key: unknown, value: unknown) => backend.write(String(key), String(value)),
    removeItem: (key: unknown) => backend.write(String(key), undefined),
    clear: () => {
      for (const key of backend.keys()) backend.write(key, undefined)
    },
    key: (index: unknown) => {
      const keys = backend.keys()
      const at = Number(index)
      return Number.isInteger(at) && at >= 0 && at < keys.length ? keys[at] : null
    },
  }
  const isMethod = (prop: PropertyKey): prop is keyof typeof methods =>
    typeof prop === "string" && Object.prototype.hasOwnProperty.call(methods, prop)
  return new Proxy(methods as unknown as Storage, {
    get(_target, prop) {
      if (prop === "length") return backend.keys().length
      if (isMethod(prop)) return methods[prop]
      if (typeof prop !== "string") return undefined
      return backend.read(prop) ?? undefined
    },
    set(_target, prop, value) {
      if (typeof prop !== "string" || prop === "length" || isMethod(prop)) return false
      backend.write(prop, String(value))
      return true
    },
    deleteProperty(_target, prop) {
      if (typeof prop !== "string") return false
      backend.write(prop, undefined)
      return true
    },
    has(_target, prop) {
      if (prop === "length" || isMethod(prop)) return true
      return typeof prop === "string" && backend.read(prop) !== null
    },
    ownKeys() {
      return backend.keys()
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== "string") return undefined
      const value = backend.read(prop)
      if (value === null) return undefined
      return { value, writable: true, enumerable: true, configurable: true }
    },
  })
}

/** How a stored JSON value reads back through `localStorage.getItem`. */
function asStorageString(value: StorageJson | undefined): string | null {
  if (value === undefined) return null
  return typeof value === "string" ? value : JSON.stringify(value)
}

function defineGlobal(scope: ArtifactStorageScope, name: string, value: unknown): void {
  try {
    Object.defineProperty(scope, name, {
      configurable: true,
      enumerable: true,
      get: () => value,
    })
  } catch {
    // A scope that refuses the definition keeps whatever it had.
  }
}

/**
 * Install `cognia.storage`, `localStorage` and `sessionStorage` on `scope`.
 * Returns the teardown, which closes the port and rejects anything pending.
 */
export function installArtifactStorage(
  scope: ArtifactStorageScope,
  port: MessagePort,
  entries: readonly StorageEntry[]
): () => void {
  const pipe = new RequestPipe(port, scope)
  const core = new StorageCore(entries, pipe, scope)

  const reportAsync = (done: Promise<void>) => {
    done.catch((error: unknown) => {
      scope.console.error("[artifact storage] a write was not saved:", error)
    })
  }

  const local = createStorageObject({
    read: (key) => asStorageString(core.cache.get(key)),
    keys: () => core.cache.keys(),
    write: (key, value) => {
      const { error, done } = core.write(key, value)
      if (error) throw writeError(scope, error)
      reportAsync(done)
    },
  })

  const sessionValues = new EntryCache([])
  const session = createStorageObject({
    read: (key) => asStorageString(sessionValues.get(key)),
    keys: () => sessionValues.keys(),
    write: (key, value) => {
      if (value === undefined) {
        sessionValues.remove(key)
        return
      }
      const error = checkStorageWrite(key, value, sessionValues.total, sessionValues.get(key))
      if (error) throw writeError(scope, error)
      sessionValues.put(key, value)
    },
  })

  const api: ArtifactStorageApi = {
    async get(key) {
      if (core.isRevoked) throw revokedError()
      if (validateStorageKey(key)) throw writeError(scope, "invalid_request")
      return core.cache.get(key) ?? null
    },
    async set(key, value) {
      const { error, done } = core.write(key, value)
      if (error) throw writeError(scope, error)
      await done
    },
    async delete(key) {
      const { error, done } = core.write(key, undefined)
      if (error) throw writeError(scope, error)
      await done
    },
    async keys() {
      if (core.isRevoked) throw revokedError()
      return core.cache.keys()
    },
  }

  try {
    Object.defineProperty(scope, "cognia", {
      configurable: true,
      enumerable: false,
      writable: true,
      value: Object.freeze({ storage: Object.freeze(api) }),
    })
  } catch {
    // See defineGlobal.
  }
  defineGlobal(scope, "localStorage", local)
  defineGlobal(scope, "sessionStorage", session)

  return () => {
    core.revoke()
    pipe.close()
  }
}
