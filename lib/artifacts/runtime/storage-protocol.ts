/**
 * The app-data storage protocol a scripted Artifact frame speaks (ADR-0261 §4).
 *
 * One shape serves every place the frame's storage can land: the in-memory
 * store a chat or dock preview gets, the trial copy a publish confirmation
 * runs on, and an installed Artifact App's data in the account database. The
 * frame's shim (`artifact-storage-shim.ts`), the parent's port host
 * (`storage-host.ts`) and the data handler all validate with these functions,
 * so a limit is defined once.
 *
 * Pure: no DOM, no Dexie, no Tauri. The shim imports it relatively, so esbuild
 * inlines it into `public/artifact-runtime/artifact-shell.js`.
 */

/** A JSON value the store accepts. Numbers must be finite. */
export type StorageJson =
  null | boolean | number | string | StorageJson[] | { [key: string]: StorageJson }

/** Entries travel as pairs, never as an object, so `__proto__` is just a key. */
export type StorageEntry = readonly [key: string, value: StorageJson]

/** Every bound the protocol enforces, in UTF-8 bytes where it is a size. */
export const STORAGE_LIMITS = Object.freeze({
  /** Keys plus their JSON-encoded values, summed over one app. */
  totalBytes: 1024 * 1024,
  /** One JSON-encoded value. */
  valueBytes: 64 * 1024,
  /** One key. */
  keyBytes: 128,
  /** Nesting depth of one value. */
  maxDepth: 32,
  /** Requests one frame may have outstanding at a time. */
  maxInFlight: 8,
  /** How long a request may wait for its answer. */
  timeoutMs: 5000,
  /** Recent request IDs a host remembers for de-duplication. */
  ledgerSize: 128,
  /** Longest accepted request ID. */
  requestIdLength: 64,
})

export const STORAGE_METHODS = ["storage.get", "storage.set", "storage.delete"] as const
export type StorageMethod = (typeof STORAGE_METHODS)[number]

export const STORAGE_ERROR_CODES = [
  "invalid_request",
  "scope_revoked",
  "quota_exceeded",
  "timeout",
] as const
export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[number]

export type StorageRequest =
  | { requestId: string; method: "storage.get"; params: { key: string } }
  | { requestId: string; method: "storage.set"; params: { key: string; value: StorageJson } }
  | { requestId: string; method: "storage.delete"; params: { key: string } }

/** What `storage.get` answers. A missing key is `exists: false, value: null`. */
export interface StorageGetResult {
  exists: boolean
  value: StorageJson | null
}

export type StorageResponse =
  | { requestId: string; ok: true; result: StorageGetResult | null }
  | { requestId: string; ok: false; error: { code: StorageErrorCode } }

const encoder = new TextEncoder()

/** UTF-8 length of `text`. */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length
}

/** `null` when `key` is acceptable, the error code otherwise. */
export function validateStorageKey(key: unknown): StorageErrorCode | null {
  if (typeof key !== "string" || key.length === 0) return "invalid_request"
  if (utf8ByteLength(key) > STORAGE_LIMITS.keyBytes) return "invalid_request"
  return null
}

/**
 * Whether `value` is plain JSON within the depth limit: no `undefined`,
 * functions, symbols, non-finite numbers, class instances or cycles.
 */
export function isStorageJson(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (depth > STORAGE_LIMITS.maxDepth) return false
  if (value === null) return true
  switch (typeof value) {
    case "boolean":
    case "string":
      return true
    case "number":
      return Number.isFinite(value)
    case "object": {
      if (seen.has(value)) return false
      seen.add(value)
      const ok = Array.isArray(value)
        ? value.every((item) => isStorageJson(item, depth + 1, seen))
        : isPlainObject(value) &&
          Object.values(value).every((item) => isStorageJson(item, depth + 1, seen))
      seen.delete(value)
      return ok
    }
    default:
      return false
  }
}

/**
 * A plain object from ANY realm: a value that crossed a `MessagePort` was
 * structured-cloned into the receiver's realm, so comparing against this
 * realm's `Object.prototype` would refuse every object the frame sends.
 */
function isPlainObject(value: object): boolean {
  if (Object.prototype.toString.call(value) !== "[object Object]") return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || Object.getPrototypeOf(proto) === null
}

/** The bytes one entry costs against the app's total. */
export function storageEntryBytes(key: string, value: StorageJson): number {
  return utf8ByteLength(key) + utf8ByteLength(JSON.stringify(value))
}

/** The bytes a whole entry set costs. */
export function storageTotalBytes(entries: Iterable<StorageEntry>): number {
  let total = 0
  for (const [key, value] of entries) total += storageEntryBytes(key, value)
  return total
}

/**
 * `null` when writing `value` under `key` fits, the error code otherwise.
 * `currentTotal` is the app's total now; `previous` is what `key` holds now.
 */
export function checkStorageWrite(
  key: string,
  value: StorageJson,
  currentTotal: number,
  previous: StorageJson | undefined
): StorageErrorCode | null {
  const keyError = validateStorageKey(key)
  if (keyError) return keyError
  if (!isStorageJson(value)) return "invalid_request"
  const encodedBytes = utf8ByteLength(JSON.stringify(value))
  if (encodedBytes > STORAGE_LIMITS.valueBytes) return "quota_exceeded"
  const before = previous === undefined ? 0 : storageEntryBytes(key, previous)
  const after = utf8ByteLength(key) + encodedBytes
  if (currentTotal - before + after > STORAGE_LIMITS.totalBytes) return "quota_exceeded"
  return null
}

/**
 * Parse an untrusted request. Returns `null` for anything that is not exactly
 * one of the three request shapes; the caller answers `invalid_request`.
 */
export function parseStorageRequest(raw: unknown): StorageRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const { requestId, method, params } = record
  if (!isRequestId(requestId)) return null
  if (!params || typeof params !== "object" || Array.isArray(params)) return null
  const fields = params as Record<string, unknown>
  if (validateStorageKey(fields.key)) return null
  const key = fields.key as string
  switch (method) {
    case "storage.get":
    case "storage.delete":
      if (Object.keys(fields).length !== 1) return null
      return { requestId, method, params: { key } }
    case "storage.set":
      if (Object.keys(fields).length !== 2 || !("value" in fields)) return null
      if (!isStorageJson(fields.value)) return null
      return { requestId, method, params: { key, value: fields.value as StorageJson } }
    default:
      return null
  }
}

/** The request ID of an otherwise-invalid message, when it carries one. */
export function requestIdOf(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null
  const id = (raw as Record<string, unknown>).requestId
  return isRequestId(id) ? id : null
}

function isRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= STORAGE_LIMITS.requestIdLength &&
    /^[A-Za-z0-9_-]+$/.test(value)
  )
}

/** Parse an untrusted response, as the shim does with what its host sends. */
export function parseStorageResponse(raw: unknown): StorageResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (!isRequestId(record.requestId)) return null
  if (record.ok === true) {
    const result = record.result
    if (result === null) return { requestId: record.requestId, ok: true, result: null }
    if (!result || typeof result !== "object") return null
    const { exists, value } = result as Record<string, unknown>
    if (typeof exists !== "boolean" || !isStorageJson(value)) return null
    return {
      requestId: record.requestId,
      ok: true,
      result: { exists, value: value as StorageJson },
    }
  }
  if (record.ok === false) {
    const code = (record.error as { code?: unknown } | undefined)?.code
    if (!STORAGE_ERROR_CODES.includes(code as StorageErrorCode)) return null
    return { requestId: record.requestId, ok: false, error: { code: code as StorageErrorCode } }
  }
  return null
}

export function storageError(requestId: string, code: StorageErrorCode): StorageResponse {
  return { requestId, ok: false, error: { code } }
}

/**
 * Remembers the last `size` requests a host answered (or is answering), so a
 * retried `requestId` gets the same result instead of a second write.
 */
export interface StorageRequestLedger {
  /** The answer to `requestId` if it is in flight or remembered. */
  lookup(requestId: string): Promise<StorageResponse> | undefined
  /** Record `requestId`'s answer; evicts the oldest past `size`. */
  record(requestId: string, answer: Promise<StorageResponse>): void
  clear(): void
}

export function createStorageRequestLedger(
  size: number = STORAGE_LIMITS.ledgerSize
): StorageRequestLedger {
  const answers = new Map<string, Promise<StorageResponse>>()
  return {
    lookup: (requestId) => answers.get(requestId),
    record(requestId, answer) {
      answers.delete(requestId)
      answers.set(requestId, answer)
      while (answers.size > size) {
        const oldest = answers.keys().next().value
        if (oldest === undefined) break
        answers.delete(oldest)
      }
    },
    clear: () => answers.clear(),
  }
}
