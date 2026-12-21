/**
 * W3C IndexedDB Key validation, comparison, extraction, injection, KeyRange,
 * and strictly order-preserving binary BLOB encoding for SQLite B-trees.
 *
 * Binary key format (prefix-free, self-delimiting, arbitrary nesting depth):
 *   0x00 = End-of-array / end-of-sequence sentinel (strictly < every type tag)
 *   0x10 = Number  + 8-byte order-preserving IEEE-754 big-endian (`-0` -> `+0`)
 *   0x20 = Date    + 8-byte order-preserving IEEE-754 big-endian (`getTime()`)
 *   0x30 = String  + UTF-16 code units (1/2/3-byte prefix-free monotonic) + 0x00
 *   0x40 = Binary  + bytes (1/2-byte prefix-free monotonic) + 0x00
 *   0x50 = Array   + encoded elements... + 0x00
 *
 * Every encoded value is strictly self-delimiting and byte-wise unsigned
 * comparison (`memcmp`, SQLite BLOB primary-key/index order) is isomorphic to
 * W3C `indexedDB.cmp(a, b)` for all valid keys at any nesting depth.
 */
import { types } from "node:util"
import { DataError } from "./errors"

export type IdbValidKey = number | Date | string | ArrayBuffer | IdbValidKey[]

const TAG_END = 0x00
const TAG_NUMBER = 0x10
const TAG_DATE = 0x20
const TAG_STRING = 0x30
const TAG_BINARY = 0x40
const TAG_ARRAY = 0x50

const floatScratch = new ArrayBuffer(8)
const floatView = new DataView(floatScratch)
const SIGN_BIT = BigInt(1) << BigInt(63)
const MASK_64 = BigInt("0xffffffffffffffff")
const ZERO_BIGINT = BigInt(0)

function isSharedArrayBuffer(value: unknown): boolean {
  return types.isSharedArrayBuffer(value)
}

function isDetachedArrayBuffer(buffer: ArrayBuffer): boolean {
  if ("detached" in buffer && typeof (buffer as { detached?: boolean }).detached === "boolean") {
    return (buffer as { detached: boolean }).detached
  }
  return false
}

/**
 * Validate and normalize an arbitrary JS value into a W3C IndexedDB key.
 * Cross-realm safe via `node:util.types`. Throws `DataError` for invalid keys.
 */
export function valueToKey(input: unknown, seen?: Set<unknown>): IdbValidKey {
  if (typeof input === "number") {
    if (Number.isNaN(input)) throw new DataError("NaN is not a valid IndexedDB key.")
    return input === 0 ? 0 : input
  }
  if (typeof input === "string") {
    return input
  }
  if (input !== null && typeof input === "object") {
    if (types.isDate(input)) {
      const time = (input as Date).getTime()
      if (Number.isNaN(time)) throw new DataError("Invalid Date is not a valid IndexedDB key.")
      return new Date(time === 0 ? 0 : time)
    }
    if (types.isArrayBuffer(input)) {
      const ab = input as ArrayBuffer
      if (isDetachedArrayBuffer(ab)) {
        throw new DataError("Detached ArrayBuffer is not a valid IndexedDB key.")
      }
      const copy = new Uint8Array(ab.byteLength)
      copy.set(new Uint8Array(ab))
      return copy.buffer
    }
    if (types.isArrayBufferView(input)) {
      const view = input as ArrayBufferView
      if (isSharedArrayBuffer(view.buffer)) {
        throw new DataError("SharedArrayBuffer view is not a valid IndexedDB key.")
      }
      if (types.isArrayBuffer(view.buffer) && isDetachedArrayBuffer(view.buffer)) {
        throw new DataError("Detached ArrayBuffer view is not a valid IndexedDB key.")
      }
      const copy = new Uint8Array(view.byteLength)
      copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
      return copy.buffer
    }
    if (Array.isArray(input)) {
      const tracker = seen ?? new Set<unknown>()
      if (tracker.has(input)) {
        throw new DataError("Cyclic array is not a valid IndexedDB key.")
      }
      tracker.add(input)
      try {
        const len = input.length
        const result: IdbValidKey[] = new Array(len)
        for (let i = 0; i < len; i += 1) {
          if (!(i in input)) {
            throw new DataError("Sparse array is not a valid IndexedDB key.")
          }
          result[i] = valueToKey(input[i], tracker)
        }
        return result
      } finally {
        tracker.delete(input)
      }
    }
  }
  throw new DataError("The parameter is not a valid IndexedDB key.")
}

/** Like `valueToKey`, returning `undefined` instead of throwing `DataError`. */
export function tryValueToKey(input: unknown): IdbValidKey | undefined {
  try {
    return valueToKey(input)
  } catch (error) {
    if (error instanceof DOMException && error.name === "DataError") return undefined
    throw error
  }
}

function keyTypeRank(key: IdbValidKey): number {
  if (typeof key === "number") return 1
  if (typeof key === "string") return 3
  if (Array.isArray(key)) return 5
  if (types.isDate(key)) return 2
  if (types.isArrayBuffer(key)) return 4
  throw new DataError("Invalid normalized IndexedDB key.")
}

/** Compare two already-normalized W3C IndexedDB keys. */
export function cmpKeys(a: IdbValidKey, b: IdbValidKey): -1 | 0 | 1 {
  const rankA = keyTypeRank(a)
  const rankB = keyTypeRank(b)
  if (rankA !== rankB) return rankA < rankB ? -1 : 1

  switch (rankA) {
    case 1: {
      const na = a as number
      const nb = b as number
      return na === nb ? 0 : na < nb ? -1 : 1
    }
    case 2: {
      const ta = (a as Date).getTime()
      const tb = (b as Date).getTime()
      return ta === tb ? 0 : ta < tb ? -1 : 1
    }
    case 3: {
      const sa = a as string
      const sb = b as string
      return sa === sb ? 0 : sa < sb ? -1 : 1
    }
    case 4: {
      const ba = new Uint8Array(a as ArrayBuffer)
      const bb = new Uint8Array(b as ArrayBuffer)
      const len = Math.min(ba.length, bb.length)
      for (let i = 0; i < len; i += 1) {
        if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1
      }
      return ba.length === bb.length ? 0 : ba.length < bb.length ? -1 : 1
    }
    case 5: {
      const aa = a as IdbValidKey[]
      const ab = b as IdbValidKey[]
      const len = Math.min(aa.length, ab.length)
      for (let i = 0; i < len; i += 1) {
        const c = cmpKeys(aa[i], ab[i])
        if (c !== 0) return c
      }
      return aa.length === ab.length ? 0 : aa.length < ab.length ? -1 : 1
    }
    default:
      throw new DataError("Invalid normalized IndexedDB key.")
  }
}

/** Public `indexedDB.cmp(first, second)`. */
export function cmp(first: unknown, second: unknown): -1 | 0 | 1 {
  if (arguments.length < 2) {
    throw new TypeError("Failed to execute 'cmp' on 'IDBFactory': 2 arguments required.")
  }
  return cmpKeys(valueToKey(first), valueToKey(second))
}

function encodeFloat64(n: number, out: number[]): void {
  const normalized = n === 0 ? 0 : n
  floatView.setFloat64(0, normalized, false)
  let bits = floatView.getBigUint64(0, false)
  bits = (bits & SIGN_BIT) !== ZERO_BIGINT ? ~bits & MASK_64 : bits | SIGN_BIT
  floatView.setBigUint64(0, bits, false)
  for (let i = 0; i < 8; i += 1) out.push(floatView.getUint8(i))
}

function decodeFloat64(bytes: Uint8Array, offset: number): number {
  for (let i = 0; i < 8; i += 1) floatView.setUint8(i, bytes[offset + i] ?? 0)
  let bits = floatView.getBigUint64(0, false)
  bits = (bits & SIGN_BIT) !== ZERO_BIGINT ? bits & ~SIGN_BIT : ~bits & MASK_64
  floatView.setBigUint64(0, bits, false)
  const val = floatView.getFloat64(0, false)
  return val === 0 ? 0 : val
}

function encodeKeyInto(key: IdbValidKey, out: number[]): void {
  if (typeof key === "number") {
    out.push(TAG_NUMBER)
    encodeFloat64(key, out)
    return
  }
  if (typeof key === "string") {
    out.push(TAG_STRING)
    for (let i = 0; i < key.length; i += 1) {
      const u = key.charCodeAt(i)
      if (u <= 0x7e) {
        out.push(u + 1)
      } else if (u <= 0x407e) {
        const c = 0x8000 + (u - 0x7f)
        out.push((c >> 8) & 0xff, c & 0xff)
      } else {
        const c = 0xc00000 | (u << 6)
        out.push((c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff)
      }
    }
    out.push(TAG_END)
    return
  }
  if (types.isDate(key)) {
    out.push(TAG_DATE)
    encodeFloat64((key as Date).getTime(), out)
    return
  }
  if (types.isArrayBuffer(key)) {
    out.push(TAG_BINARY)
    const bytes = new Uint8Array(key as ArrayBuffer)
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i]
      if (b <= 0x7e) {
        out.push(b + 1)
      } else {
        out.push(0x80, b)
      }
    }
    out.push(TAG_END)
    return
  }
  if (Array.isArray(key)) {
    out.push(TAG_ARRAY)
    for (let i = 0; i < key.length; i += 1) {
      encodeKeyInto(key[i], out)
    }
    out.push(TAG_END)
    return
  }
  throw new DataError("Cannot encode invalid IndexedDB key.")
}

/** Encode a normalized W3C IndexedDB key into a byte-wise sortable SQLite BLOB. */
export function encodeIdbKey(key: IdbValidKey): Uint8Array {
  const out: number[] = []
  encodeKeyInto(key, out)
  return Uint8Array.from(out)
}

function decodeKeyAt(bytes: Uint8Array, cursor: { pos: number }): IdbValidKey {
  if (cursor.pos >= bytes.length) {
    throw new DataError("Truncated encoded IndexedDB key.")
  }
  const tag = bytes[cursor.pos++]
  switch (tag) {
    case TAG_NUMBER: {
      if (cursor.pos + 8 > bytes.length) throw new DataError("Truncated encoded Number key.")
      const n = decodeFloat64(bytes, cursor.pos)
      cursor.pos += 8
      return n
    }
    case TAG_DATE: {
      if (cursor.pos + 8 > bytes.length) throw new DataError("Truncated encoded Date key.")
      const ms = decodeFloat64(bytes, cursor.pos)
      cursor.pos += 8
      return new Date(ms)
    }
    case TAG_STRING: {
      const units: number[] = []
      while (cursor.pos < bytes.length) {
        const b = bytes[cursor.pos++]
        if (b === TAG_END) break
        if ((b & 0x80) === 0) {
          units.push(b - 1)
        } else if ((b & 0x40) === 0) {
          const b2 = bytes[cursor.pos++]
          units.push((((b & 0x3f) << 8) | b2) + 0x7f)
        } else {
          const b2 = bytes[cursor.pos++]
          const b3 = bytes[cursor.pos++]
          units.push(((b & 0x3f) << 10) | (b2 << 2) | (b3 >> 6))
        }
      }
      // Build string in bounded chunks to avoid call-stack limits on long keys.
      if (units.length === 0) return ""
      if (units.length <= 4096) return String.fromCharCode(...units)
      let out = ""
      for (let i = 0; i < units.length; i += 4096) {
        out += String.fromCharCode(...units.slice(i, i + 4096))
      }
      return out
    }
    case TAG_BINARY: {
      const raw: number[] = []
      while (cursor.pos < bytes.length) {
        const b = bytes[cursor.pos++]
        if (b === TAG_END) break
        if (b <= 0x7f) {
          raw.push(b - 1)
        } else if (b === 0x80) {
          raw.push(bytes[cursor.pos++])
        } else {
          throw new DataError(`Corrupt Binary key byte: ${b}`)
        }
      }
      return Uint8Array.from(raw).buffer
    }
    case TAG_ARRAY: {
      const items: IdbValidKey[] = []
      while (cursor.pos < bytes.length && bytes[cursor.pos] !== TAG_END) {
        items.push(decodeKeyAt(bytes, cursor))
      }
      if (cursor.pos < bytes.length && bytes[cursor.pos] === TAG_END) {
        cursor.pos += 1
      }
      return items
    }
    default:
      throw new DataError(`Unknown encoded IndexedDB key tag: ${tag}`)
  }
}

/** Decode a SQLite BLOB back into its W3C IndexedDB key. */
export function decodeIdbKey(bytes: Uint8Array): IdbValidKey {
  return decodeKeyAt(bytes, { pos: 0 })
}

/** Compare two encoded binary keys identically to SQLite BLOB `memcmp`. */
export function compareEncodedKeys(a: Uint8Array, b: Uint8Array): -1 | 0 | 1 {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
}

// ── KeyPath validation, extraction & injection (W3C IndexedDB §4.1) ──────────

const IDENTIFIER_PART = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u

export function isValidKeyPath(keyPath: unknown): keyPath is string | string[] {
  if (typeof keyPath === "string") {
    if (keyPath === "") return true
    const parts = keyPath.split(".")
    return parts.every((part) => IDENTIFIER_PART.test(part))
  }
  if (Array.isArray(keyPath)) {
    return (
      keyPath.length > 0 &&
      keyPath.every((item) => typeof item === "string" && isValidKeyPath(item))
    )
  }
  return false
}

export function validateKeyPath(keyPath: unknown): string | string[] {
  if (Array.isArray(keyPath)) {
    const converted = keyPath.map((part) => String(part))
    if (!isValidKeyPath(converted)) {
      throw new DOMException("The keyPath argument contains an invalid key path.", "SyntaxError")
    }
    return converted
  }
  const str = String(keyPath)
  if (!isValidKeyPath(str)) {
    throw new DOMException("The keyPath argument contains an invalid key path.", "SyntaxError")
  }
  return str
}

function isBlobLike(
  value: unknown
): value is { size: number; type: string; name?: string; lastModified?: number } {
  if (value === null || typeof value !== "object") return false
  const tag = Object.prototype.toString.call(value)
  return tag === "[object Blob]" || tag === "[object File]"
}

/**
 * Evaluate a single or compound keyPath against a value per W3C IndexedDB
 * "evaluate a key path on a value" (§4.1). Returns `{ found, value }`.
 */
export function evaluateKeyPath(
  keyPath: string | string[],
  value: unknown
): { found: boolean; value: unknown } {
  if (Array.isArray(keyPath)) {
    const result: unknown[] = []
    for (const item of keyPath) {
      const evaluated = evaluateKeyPath(item, value)
      if (!evaluated.found) return { found: false, value: undefined }
      result.push(evaluated.value)
    }
    return { found: true, value: result }
  }
  if (keyPath === "") return { found: true, value }

  const identifiers = keyPath.split(".")
  let cursor: unknown = value
  for (const id of identifiers) {
    if (typeof cursor === "string") {
      if (id === "length") {
        cursor = cursor.length
        continue
      }
      return { found: false, value: undefined }
    }
    if (cursor === null || typeof cursor !== "object") {
      return { found: false, value: undefined }
    }
    if (Array.isArray(cursor) && id === "length") {
      cursor = cursor.length
      continue
    }
    if (isBlobLike(cursor)) {
      if (id === "size") {
        cursor = cursor.size
        continue
      }
      if (id === "type") {
        cursor = cursor.type
        continue
      }
      if (Object.prototype.toString.call(cursor) === "[object File]") {
        if (id === "name") {
          cursor = cursor.name
          continue
        }
        if (id === "lastModified") {
          cursor = cursor.lastModified
          continue
        }
      }
    }
    if (!Object.prototype.hasOwnProperty.call(cursor, id)) {
      return { found: false, value: undefined }
    }
    cursor = (cursor as Record<string, unknown>)[id]
  }
  return { found: true, value: cursor }
}

/**
 * Extract a valid IndexedDB key from `value` using `keyPath`.
 * Returns `{ found: false }` if the path does not exist, or throws `DataError`
 * if the path exists (or compound element exists) and yields an invalid key.
 */
export function extractKey(
  keyPath: string | string[],
  value: unknown,
  multiEntry = false
): { found: boolean; key?: IdbValidKey; multiKeys?: IdbValidKey[] } {
  const evaluated = evaluateKeyPath(keyPath, value)
  if (!evaluated.found) return { found: false }

  if (multiEntry && Array.isArray(evaluated.value)) {
    // Per W3C spec: skip invalid elements and deduplicate by W3C key equality.
    const seenHex = new Set<string>()
    const keys: IdbValidKey[] = []
    for (const item of evaluated.value) {
      const k = tryValueToKey(item)
      if (k === undefined) continue
      const hex = Buffer.from(encodeIdbKey(k)).toString("hex")
      if (!seenHex.has(hex)) {
        seenHex.add(hex)
        keys.push(k)
      }
    }
    return { found: keys.length > 0, multiKeys: keys }
  }

  return { found: true, key: valueToKey(evaluated.value) }
}

/** W3C IndexedDB "check that a key could be injected into a value". */
export function canInjectKey(keyPath: string, value: unknown): boolean {
  if (keyPath === "") return false
  const identifiers = keyPath.split(".")
  identifiers.pop()
  let cursor: unknown = value
  for (const id of identifiers) {
    if (cursor === null || typeof cursor !== "object") return false
    if (!Object.prototype.hasOwnProperty.call(cursor, id)) return true
    cursor = (cursor as Record<string, unknown>)[id]
  }
  return cursor !== null && typeof cursor === "object"
}

/** W3C IndexedDB "inject a key into a value using a key path". */
export function injectKey(keyPath: string, value: unknown, key: IdbValidKey): void {
  const identifiers = keyPath.split(".")
  const last = identifiers.pop()!
  let cursor: unknown = value
  for (const id of identifiers) {
    if (cursor === null || typeof cursor !== "object") {
      throw new DataError("Cannot inject key into non-object value.")
    }
    if (!Object.prototype.hasOwnProperty.call(cursor, id)) {
      Object.defineProperty(cursor, id, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {},
      })
    }
    cursor = (cursor as Record<string, unknown>)[id]
  }
  if (cursor === null || typeof cursor !== "object") {
    throw new DataError("Cannot inject key into non-object value.")
  }
  Object.defineProperty(cursor, last, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: key,
  })
}

// ── W3C IDBKeyRange ──────────────────────────────────────────────────────────

export class SqliteIDBKeyRange implements IDBKeyRange {
  readonly lower: IdbValidKey | undefined
  readonly upper: IdbValidKey | undefined
  readonly lowerOpen: boolean
  readonly upperOpen: boolean

  constructor(lower?: IdbValidKey, upper?: IdbValidKey, lowerOpen = false, upperOpen = false) {
    this.lower = lower
    this.upper = upper
    this.lowerOpen = lowerOpen
    this.upperOpen = upperOpen
  }

  static only(value: unknown): SqliteIDBKeyRange {
    if (arguments.length === 0) throw new TypeError("IDBKeyRange.only requires 1 argument.")
    const key = valueToKey(value)
    return new SqliteIDBKeyRange(key, key, false, false)
  }

  static lowerBound(lower: unknown, open = false): SqliteIDBKeyRange {
    if (arguments.length === 0)
      throw new TypeError("IDBKeyRange.lowerBound requires at least 1 argument.")
    return new SqliteIDBKeyRange(valueToKey(lower), undefined, Boolean(open), true)
  }

  static upperBound(upper: unknown, open = false): SqliteIDBKeyRange {
    if (arguments.length === 0)
      throw new TypeError("IDBKeyRange.upperBound requires at least 1 argument.")
    return new SqliteIDBKeyRange(undefined, valueToKey(upper), true, Boolean(open))
  }

  static bound(
    lower: unknown,
    upper: unknown,
    lowerOpen = false,
    upperOpen = false
  ): SqliteIDBKeyRange {
    if (arguments.length < 2)
      throw new TypeError("IDBKeyRange.bound requires at least 2 arguments.")
    const l = valueToKey(lower)
    const u = valueToKey(upper)
    const order = cmpKeys(l, u)
    if (order > 0) {
      throw new DataError("The lower key is greater than the upper key.")
    }
    if (order === 0 && (lowerOpen || upperOpen)) {
      throw new DataError("The lower key and upper key are equal and one of the bounds is open.")
    }
    return new SqliteIDBKeyRange(l, u, Boolean(lowerOpen), Boolean(upperOpen))
  }

  includes(key: unknown): boolean {
    if (arguments.length === 0) throw new TypeError("IDBKeyRange.includes requires 1 argument.")
    const normalized = valueToKey(key)
    if (this.lower !== undefined) {
      const c = cmpKeys(normalized, this.lower)
      if (c < 0 || (c === 0 && this.lowerOpen)) return false
    }
    if (this.upper !== undefined) {
      const c = cmpKeys(normalized, this.upper)
      if (c > 0 || (c === 0 && this.upperOpen)) return false
    }
    return true
  }

  get [Symbol.toStringTag](): string {
    return "IDBKeyRange"
  }
}

export function isKeyRangeLike(value: unknown): value is IDBKeyRange {
  if (value === null || typeof value !== "object") return false
  if (value instanceof SqliteIDBKeyRange) return true
  return (
    Object.prototype.toString.call(value) === "[object IDBKeyRange]" ||
    ("lower" in value &&
      "upper" in value &&
      "lowerOpen" in value &&
      "upperOpen" in value &&
      typeof (value as IDBKeyRange).includes === "function")
  )
}

/**
 * Convert an optional query argument (undefined | null | IDBKeyRange | IDBValidKey)
 * into a normalized `SqliteIDBKeyRange | undefined`.
 */
export function normalizeQueryRange(
  query: unknown,
  nullDisallowed = false
): SqliteIDBKeyRange | undefined {
  if (query === undefined || query === null) {
    if (nullDisallowed) throw new DataError("A valid key or IDBKeyRange is required.")
    return undefined
  }
  if (isKeyRangeLike(query)) {
    const lower = query.lower === undefined ? undefined : valueToKey(query.lower)
    const upper = query.upper === undefined ? undefined : valueToKey(query.upper)
    return new SqliteIDBKeyRange(lower, upper, Boolean(query.lowerOpen), Boolean(query.upperOpen))
  }
  return SqliteIDBKeyRange.only(query)
}
