/**
 * Structured-clone value codec for `sqlite-indexeddb`.
 *
 * Two wire codecs stored per row in `idb_records.value_codec`:
 *   - `VALUE_CODEC_JSON (2)`: fast-path UTF-8 JSON for plain JSON values (objects,
 *     arrays, strings, finite numbers without -0, booleans, null) that contain
 *     no `$cogniaSnapshotValue` sentinel key and no cyclic/shared refs.
 *   - `VALUE_CODEC_ENVELOPE (1)`: lossless structured-clone JSON envelope
 *     (compatible with `$cogniaSnapshotValue`) supporting `Date`, `RegExp`,
 *     `Map`, `Set`, `Error`, `BigInt`, `undefined`, `-0`, `NaN`, `±Infinity`,
 *     boxed primitives, `ArrayBuffer`, `DataView`, all `TypedArray`s, `Blob`,
 *     `File`, cyclic/shared references, and (in memory mode) non-extractable
 *     host objects like `CryptoKey`.
 *
 * Cross-realm safe via `node:util.types` so values created inside Jest's `jsdom`
 * VM context encode and decode accurately.
 */
import { Buffer } from "node:buffer"
import { types } from "node:util"
import {
  INLINE_BINARY_LIMIT,
  readBinarySync,
  writeBinaryAsync,
  writeBinarySync,
} from "./binary-store"
import { DataCloneError } from "./errors"

export const VALUE_CODEC_ENVELOPE = 1 as const
export const VALUE_CODEC_JSON = 2 as const
export type StoredValueCodec = typeof VALUE_CODEC_ENVELOPE | typeof VALUE_CODEC_JSON

const ENVELOPE_KEY = "$cogniaSnapshotValue"

const TYPED_ARRAY_CTORS = {
  uint8array: Uint8Array,
  int8array: Int8Array,
  uint8clampedarray: Uint8ClampedArray,
  int16array: Int16Array,
  uint16array: Uint16Array,
  int32array: Int32Array,
  uint32array: Uint32Array,
  float32array: Float32Array,
  float64array: Float64Array,
  bigint64array: BigInt64Array,
  biguint64array: BigUint64Array,
} as const

interface TypedArrayCtorLike {
  readonly BYTES_PER_ELEMENT: number
  new (buffer: ArrayBuffer): ArrayBufferView
}

const TYPED_ARRAY_MAP: Record<string, TypedArrayCtorLike> = (() => {
  const map: Record<string, TypedArrayCtorLike> = { ...TYPED_ARRAY_CTORS }
  const f16 = (globalThis as { Float16Array?: TypedArrayCtorLike }).Float16Array
  if (f16) map.float16array = f16
  return map
})()

const TYPED_ARRAY_TAG_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag
)!.get!

/**
 * WeakMap of Blob/File instances decoded from a specific `<root>/binary/<ref>`,
 * enabling O(1) zero-copy re-writes when a row containing an unchanged Blob is
 * updated and `put()` back into the same store.
 */
const knownBlobRefs = new WeakMap<object, { root: string; fileRef: string; byteLength: number }>()

/**
 * Per-process in-memory handle table for non-serializable structured-cloneable
 * host objects (specifically non-extractable WebCrypto `CryptoKey` used by
 * `lib/accounts/quick-unlock/device-pepper.ts` in tests / memory mode).
 */
let nextHostObjectId = 1
const memoryHostObjects = new Map<number, object>()

function isBlobLike(value: unknown): value is Blob {
  if (value === null || typeof value !== "object") return false
  if (typeof Blob !== "undefined" && value instanceof Blob) return true
  const tag = Object.prototype.toString.call(value)
  return (
    (tag === "[object Blob]" || tag === "[object File]") && typeof (value as Blob).size === "number"
  )
}

async function readBlobBytesAsync(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer())
  }
  if (typeof FileReader !== "undefined") {
    return new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read Blob via FileReader"))
      reader.readAsArrayBuffer(blob)
    })
  }
  // jsdom internal fallback when FileReader is unavailable in node realm
  if (typeof blob.text === "function") {
    return new TextEncoder().encode(await blob.text())
  }
  throw new Error("Blob does not expose arrayBuffer(), FileReader, or text()")
}

function isFileLike(value: unknown): value is File {
  if (!isBlobLike(value)) return false
  if (typeof File !== "undefined" && value instanceof File) return true
  return (
    Object.prototype.toString.call(value) === "[object File]" &&
    typeof (value as File).name === "string"
  )
}

function isCryptoKeyLike(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false
  if (types.isCryptoKey(value)) return true
  return Object.prototype.toString.call(value) === "[object CryptoKey]"
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Assigning `__proto__` sets the prototype and drops the entry; define it instead. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key !== "__proto__") {
    target[key] = value
    return
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/**
 * Check whether `value` can take the ultra-fast direct `JSON.stringify` path
 * without losing any structured-clone fidelity.
 */
function canUseFastJson(value: unknown, ancestors: Set<object>): boolean {
  if (value === null) return true
  const t = typeof value
  if (t === "string" || t === "boolean") return true
  if (t === "number") {
    return Number.isFinite(value) && !Object.is(value, -0)
  }
  if (t !== "object") return false
  const obj = value as object
  if (ancestors.has(obj)) return false
  if (Array.isArray(obj)) {
    ancestors.add(obj)
    for (let i = 0; i < obj.length; i += 1) {
      if (!(i in obj)) {
        ancestors.delete(obj)
        return false
      }
      if (!canUseFastJson(obj[i], ancestors)) {
        ancestors.delete(obj)
        return false
      }
    }
    ancestors.delete(obj)
    return true
  }
  if (!isPlainObject(obj)) return false
  // Quick reject built-in exotic objects even if prototype matches across realms
  if (
    types.isDate(obj) ||
    types.isRegExp(obj) ||
    types.isMap(obj) ||
    types.isSet(obj) ||
    types.isArrayBuffer(obj) ||
    types.isArrayBufferView(obj) ||
    types.isNativeError(obj) ||
    isBlobLike(obj) ||
    isCryptoKeyLike(obj)
  ) {
    return false
  }
  const record = obj as Record<string, unknown>
  const keys = Object.keys(record)
  ancestors.add(obj)
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]
    if (k === ENVELOPE_KEY) {
      ancestors.delete(obj)
      return false
    }
    if (!canUseFastJson(record[k], ancestors)) {
      ancestors.delete(obj)
      return false
    }
  }
  ancestors.delete(obj)
  return true
}

export interface StagedBlob {
  id: number
  blob: Blob
  isFile: boolean
  mediaType: string
  name?: string
  lastModified?: number
  byteLength: number
  /** Pre-resolved side-file reference when reusing an unchanged decoded Blob. */
  existingRef?: string
}

export interface StagedBinary {
  id: number
  bytes: Uint8Array
}

export interface PreparedValue {
  /** Fast path: already encoded synchronously with no pending Blobs or side files. */
  readonly syncEncoded?: { codec: StoredValueCodec; bytes: Uint8Array }
  /** Cloned tree (used when async Blob staging or envelope encoding is needed). */
  readonly needsAsync: boolean
  /** Materialize into SQLite BLOB + optional `<root>/binary/<sha256>` side files. */
  encodeAsync(binaryRoot?: string): Promise<{ codec: StoredValueCodec; bytes: Uint8Array }>
  /** Synchronous encode (throws if uncached Blobs need async extraction). */
  encodeSync(binaryRoot?: string): { codec: StoredValueCodec; bytes: Uint8Array }
  /** Return a fresh in-memory structured clone for key extraction/injection. */
  readonly snapshotValue: unknown
}

function copyBytesFromBuffer(
  buffer: ArrayBufferLike,
  byteOffset: number,
  byteLength: number
): Uint8Array {
  const out = new Uint8Array(byteLength)
  out.set(new Uint8Array(buffer, byteOffset, byteLength))
  return out
}

interface SnapshotContext {
  binaryRoot?: string
  allowMemoryHostObjects: boolean
  seen: Map<object, unknown>
  pendingBlobs: StagedBlob[]
  largeBinaries: StagedBinary[]
  hasSpecial: boolean
}

function snapshotAndValidate(value: unknown, ctx: SnapshotContext): unknown {
  if (value === null || value === undefined) {
    if (value === undefined) ctx.hasSpecial = true
    return value
  }
  const t = typeof value
  if (t === "string" || t === "boolean") return value
  if (t === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) ctx.hasSpecial = true
    return value
  }
  if (t === "bigint") {
    ctx.hasSpecial = true
    return value
  }
  if (t === "function" || t === "symbol") {
    throw new DataCloneError(`Value of type ${t} cannot be cloned for IndexedDB storage.`)
  }

  const obj = value as object
  if (ctx.seen.has(obj)) {
    ctx.hasSpecial = true
    return ctx.seen.get(obj)
  }

  if (types.isSharedArrayBuffer(obj)) {
    throw new DataCloneError("SharedArrayBuffer cannot be persisted in IndexedDB.")
  }

  if (isCryptoKeyLike(obj)) {
    if (!ctx.allowMemoryHostObjects) {
      throw new DataCloneError("CryptoKey cannot be serialized to disk in sqlite-indexeddb.")
    }
    ctx.hasSpecial = true
    ctx.seen.set(obj, obj)
    return obj
  }

  if (isBlobLike(obj)) {
    ctx.hasSpecial = true
    const cached = knownBlobRefs.get(obj)
    const existingRef =
      cached && ctx.binaryRoot && cached.root === ctx.binaryRoot && cached.byteLength === obj.size
        ? cached.fileRef
        : undefined
    const file = isFileLike(obj)
    const staged: StagedBlob = {
      id: ctx.pendingBlobs.length,
      blob: obj,
      isFile: file,
      mediaType: obj.type ?? "",
      name: file ? obj.name : undefined,
      lastModified: file ? obj.lastModified : undefined,
      byteLength: obj.size,
      existingRef,
    }
    ctx.pendingBlobs.push(staged)
    ctx.seen.set(obj, obj)
    return obj
  }

  if (types.isDate(obj)) {
    ctx.hasSpecial = true
    const copy = new Date((obj as Date).getTime())
    ctx.seen.set(obj, copy)
    return copy
  }

  if (types.isRegExp(obj)) {
    ctx.hasSpecial = true
    const re = obj as RegExp
    const copy = new RegExp(re.source, re.flags)
    copy.lastIndex = re.lastIndex
    ctx.seen.set(obj, copy)
    return copy
  }

  if (types.isArrayBuffer(obj)) {
    ctx.hasSpecial = true
    const ab = obj as ArrayBuffer
    if ("detached" in ab && (ab as { detached?: boolean }).detached) {
      throw new DataCloneError("Detached ArrayBuffer cannot be cloned.")
    }
    const bytes = copyBytesFromBuffer(ab, 0, ab.byteLength)
    if (ctx.binaryRoot && bytes.byteLength > INLINE_BINARY_LIMIT) {
      ctx.largeBinaries.push({ id: ctx.largeBinaries.length, bytes })
    }
    const copy = bytes.buffer
    ctx.seen.set(obj, copy)
    return copy
  }

  if (types.isArrayBufferView(obj)) {
    ctx.hasSpecial = true
    const view = obj as ArrayBufferView
    if (types.isSharedArrayBuffer(view.buffer)) {
      throw new DataCloneError("SharedArrayBuffer view cannot be persisted in IndexedDB.")
    }
    const bytes = copyBytesFromBuffer(view.buffer, view.byteOffset, view.byteLength)
    if (ctx.binaryRoot && bytes.byteLength > INLINE_BINARY_LIMIT) {
      ctx.largeBinaries.push({ id: ctx.largeBinaries.length, bytes })
    }
    let copy: ArrayBufferView
    if (types.isDataView(obj)) {
      copy = new DataView(bytes.buffer as ArrayBuffer)
    } else {
      const tag = (TYPED_ARRAY_TAG_GETTER.call(obj) as string).toLowerCase()
      const Ctor = TYPED_ARRAY_MAP[tag] ?? Uint8Array
      copy = new Ctor(bytes.buffer as ArrayBuffer)
    }
    ctx.seen.set(obj, copy)
    return copy
  }

  if (types.isMap(obj)) {
    ctx.hasSpecial = true
    const copy = new Map()
    ctx.seen.set(obj, copy)
    for (const [k, v] of (obj as Map<unknown, unknown>).entries()) {
      copy.set(snapshotAndValidate(k, ctx), snapshotAndValidate(v, ctx))
    }
    return copy
  }

  if (types.isSet(obj)) {
    ctx.hasSpecial = true
    const copy = new Set()
    ctx.seen.set(obj, copy)
    for (const v of (obj as Set<unknown>).values()) {
      copy.add(snapshotAndValidate(v, ctx))
    }
    return copy
  }

  if (types.isNativeError(obj)) {
    ctx.hasSpecial = true
    const err = obj as Error & { cause?: unknown }
    const copy = new Error(err.message)
    copy.name = err.name
    if (err.stack !== undefined) copy.stack = err.stack
    if ("cause" in err && err.cause !== undefined) {
      ;(copy as Error & { cause?: unknown }).cause = snapshotAndValidate(err.cause, ctx)
    }
    ctx.seen.set(obj, copy)
    return copy
  }

  if (types.isBooleanObject(obj)) {
    ctx.hasSpecial = true
    const copy = Object(Boolean.prototype.valueOf.call(obj))
    ctx.seen.set(obj, copy)
    return copy
  }
  if (types.isNumberObject(obj)) {
    ctx.hasSpecial = true
    const copy = Object(Number.prototype.valueOf.call(obj))
    ctx.seen.set(obj, copy)
    return copy
  }
  if (types.isStringObject(obj)) {
    ctx.hasSpecial = true
    const copy = Object(String.prototype.valueOf.call(obj))
    ctx.seen.set(obj, copy)
    return copy
  }
  if (types.isBigIntObject(obj)) {
    ctx.hasSpecial = true
    const copy = Object(BigInt.prototype.valueOf.call(obj))
    ctx.seen.set(obj, copy)
    return copy
  }

  if (types.isWeakMap(obj) || types.isWeakSet(obj) || types.isPromise(obj) || types.isProxy(obj)) {
    throw new DataCloneError("Non-cloneable object passed to IndexedDB.")
  }

  if (Array.isArray(obj)) {
    const copy: unknown[] = new Array(obj.length)
    ctx.seen.set(obj, copy)
    for (let i = 0; i < obj.length; i += 1) {
      if (i in obj) {
        copy[i] = snapshotAndValidate(obj[i], ctx)
      } else {
        ctx.hasSpecial = true
      }
    }
    return copy
  }

  // Plain object or custom class instance (W3C structured clone copies own enumerable string properties)
  const copy: Record<string, unknown> = {}
  ctx.seen.set(obj, copy)
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    if (key === ENVELOPE_KEY) ctx.hasSpecial = true
    setOwn(copy, key, snapshotAndValidate((obj as Record<string, unknown>)[key], ctx))
  }
  return copy
}

interface EncodeEnvelopeOptions {
  binaryRoot?: string
  stagedBlobData?: Map<object, { fileRef?: string; bytes?: Uint8Array }>
  stagedBufferRefs?: Map<ArrayBufferLike, string>
  allowMemoryHostObjects: boolean
  sharedObjects?: Set<object>
}

function collectSharedObjects(value: unknown, seen: Set<object>, shared: Set<object>): void {
  if (value === null || typeof value !== "object") return
  const obj = value as object
  if (seen.has(obj)) {
    shared.add(obj)
    return
  }
  seen.add(obj)
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      if (i in obj) collectSharedObjects(obj[i], seen, shared)
    }
    return
  }
  if (types.isMap(obj)) {
    for (const [k, v] of (obj as Map<unknown, unknown>).entries()) {
      collectSharedObjects(k, seen, shared)
      collectSharedObjects(v, seen, shared)
    }
    return
  }
  if (types.isSet(obj)) {
    for (const v of (obj as Set<unknown>).values()) collectSharedObjects(v, seen, shared)
    return
  }
  if (
    types.isDate(obj) ||
    types.isRegExp(obj) ||
    types.isArrayBuffer(obj) ||
    types.isArrayBufferView(obj) ||
    isBlobLike(obj) ||
    isCryptoKeyLike(obj)
  ) {
    return
  }
  for (const v of Object.values(obj as Record<string, unknown>)) {
    collectSharedObjects(v, seen, shared)
  }
}

function encodeEnvelopeNode(
  value: unknown,
  opts: EncodeEnvelopeOptions,
  visited: Map<object, number>,
  nextRef: { id: number }
): unknown {
  if (value === null) return null
  if (value === undefined) return { [ENVELOPE_KEY]: { type: "undefined" } }
  const t = typeof value
  if (t === "string" || t === "boolean") return value
  if (t === "number") {
    if (Number.isNaN(value)) return { [ENVELOPE_KEY]: { type: "number", value: "NaN" } }
    if (value === Infinity) return { [ENVELOPE_KEY]: { type: "number", value: "Infinity" } }
    if (value === -Infinity) return { [ENVELOPE_KEY]: { type: "number", value: "-Infinity" } }
    if (Object.is(value, -0)) return { [ENVELOPE_KEY]: { type: "number", value: "-0" } }
    return value
  }
  if (t === "bigint") {
    return { [ENVELOPE_KEY]: { type: "bigint", value: value.toString() } }
  }

  const obj = value as object
  const existingId = visited.get(obj)
  if (existingId !== undefined) {
    return { [ENVELOPE_KEY]: { type: "ref", id: existingId } }
  }

  if (isCryptoKeyLike(obj)) {
    if (!opts.allowMemoryHostObjects) {
      throw new DataCloneError("CryptoKey cannot be encoded to disk.")
    }
    const handleId = nextHostObjectId++
    memoryHostObjects.set(handleId, obj)
    return { [ENVELOPE_KEY]: { type: "host-object", handleId } }
  }

  if (types.isDate(obj)) {
    const ms = (obj as Date).getTime()
    return { [ENVELOPE_KEY]: { type: "date", value: Number.isNaN(ms) ? "NaN" : ms } }
  }

  if (types.isRegExp(obj)) {
    const re = obj as RegExp
    return {
      [ENVELOPE_KEY]: {
        type: "regexp",
        source: re.source,
        flags: re.flags,
        lastIndex: re.lastIndex,
      },
    }
  }

  if (types.isBooleanObject(obj)) {
    return { [ENVELOPE_KEY]: { type: "boxed-boolean", value: Boolean.prototype.valueOf.call(obj) } }
  }
  if (types.isNumberObject(obj)) {
    const n = Number.prototype.valueOf.call(obj)
    return {
      [ENVELOPE_KEY]: {
        type: "boxed-number",
        value: Number.isNaN(n)
          ? "NaN"
          : n === Infinity
            ? "Infinity"
            : n === -Infinity
              ? "-Infinity"
              : Object.is(n, -0)
                ? "-0"
                : n,
      },
    }
  }
  if (types.isStringObject(obj)) {
    return { [ENVELOPE_KEY]: { type: "boxed-string", value: String.prototype.valueOf.call(obj) } }
  }
  if (types.isBigIntObject(obj)) {
    return {
      [ENVELOPE_KEY]: {
        type: "boxed-bigint",
        value: BigInt.prototype.valueOf.call(obj).toString(),
      },
    }
  }

  if (isBlobLike(obj)) {
    const file = isFileLike(obj)
    const staged = opts.stagedBlobData?.get(obj)
    const base: Record<string, unknown> = {
      type: file ? "file" : "blob",
      mediaType: obj.type ?? "",
      byteLength: obj.size,
      ...(file ? { name: obj.name, lastModified: obj.lastModified } : {}),
    }
    if (staged?.fileRef) {
      base.fileRef = staged.fileRef
    } else if (staged?.bytes) {
      if (opts.binaryRoot && staged.bytes.byteLength > INLINE_BINARY_LIMIT) {
        base.fileRef = writeBinarySync(opts.binaryRoot, staged.bytes)
      } else {
        base.base64 = Buffer.from(staged.bytes).toString("base64")
      }
    } else {
      throw new Error("Blob bytes were not staged prior to synchronous encoding.")
    }
    return { [ENVELOPE_KEY]: base }
  }

  if (types.isArrayBuffer(obj)) {
    const bytes = new Uint8Array(obj as ArrayBuffer)
    const preRef = opts.stagedBufferRefs?.get(obj as ArrayBuffer)
    if (preRef) {
      return {
        [ENVELOPE_KEY]: { type: "arraybuffer", fileRef: preRef, byteLength: bytes.byteLength },
      }
    }
    if (opts.binaryRoot && bytes.byteLength > INLINE_BINARY_LIMIT) {
      return {
        [ENVELOPE_KEY]: {
          type: "arraybuffer",
          fileRef: writeBinarySync(opts.binaryRoot, bytes),
          byteLength: bytes.byteLength,
        },
      }
    }
    return {
      [ENVELOPE_KEY]: {
        type: "arraybuffer",
        base64: Buffer.from(bytes).toString("base64"),
        byteLength: bytes.byteLength,
      },
    }
  }

  if (types.isArrayBufferView(obj)) {
    const view = obj as ArrayBufferView
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    const kind = types.isDataView(obj)
      ? "dataview"
      : (TYPED_ARRAY_TAG_GETTER.call(obj) as string).toLowerCase()
    const preRef = opts.stagedBufferRefs?.get(view.buffer)
    if (preRef && view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) {
      return { [ENVELOPE_KEY]: { type: kind, fileRef: preRef, byteLength: bytes.byteLength } }
    }
    if (opts.binaryRoot && bytes.byteLength > INLINE_BINARY_LIMIT) {
      return {
        [ENVELOPE_KEY]: {
          type: kind,
          fileRef: writeBinarySync(opts.binaryRoot, bytes),
          byteLength: bytes.byteLength,
        },
      }
    }
    return {
      [ENVELOPE_KEY]: {
        type: kind,
        base64: Buffer.from(bytes).toString("base64"),
        byteLength: bytes.byteLength,
      },
    }
  }

  const refId = nextRef.id++
  visited.set(obj, refId)

  if (types.isMap(obj)) {
    const entries: unknown[] = []
    for (const [k, v] of (obj as Map<unknown, unknown>).entries()) {
      entries.push([
        encodeEnvelopeNode(k, opts, visited, nextRef),
        encodeEnvelopeNode(v, opts, visited, nextRef),
      ])
    }
    return { [ENVELOPE_KEY]: { type: "map", id: refId, entries } }
  }

  if (types.isSet(obj)) {
    const items: unknown[] = []
    for (const v of (obj as Set<unknown>).values()) {
      items.push(encodeEnvelopeNode(v, opts, visited, nextRef))
    }
    return { [ENVELOPE_KEY]: { type: "set", id: refId, values: items } }
  }

  if (types.isNativeError(obj)) {
    const err = obj as Error & { cause?: unknown }
    return {
      [ENVELOPE_KEY]: {
        type: "error",
        id: refId,
        name: err.name,
        message: err.message,
        ...(err.stack !== undefined ? { stack: err.stack } : {}),
        ...("cause" in err && err.cause !== undefined
          ? { cause: encodeEnvelopeNode(err.cause, opts, visited, nextRef) }
          : {}),
      },
    }
  }

  if (Array.isArray(obj)) {
    let sparse = false
    for (let i = 0; i < obj.length; i += 1) {
      if (!(i in obj)) {
        sparse = true
        break
      }
    }
    if (sparse || opts.sharedObjects?.has(obj)) {
      const entries: Array<[number, unknown]> = []
      for (let i = 0; i < obj.length; i += 1) {
        if (i in obj) entries.push([i, encodeEnvelopeNode(obj[i], opts, visited, nextRef)])
      }
      return { [ENVELOPE_KEY]: { type: "sparse-array", id: refId, length: obj.length, entries } }
    }
    return obj.map((item) => encodeEnvelopeNode(item, opts, visited, nextRef))
  }

  const source = obj as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const keys = Object.keys(source)
  if (keys.includes(ENVELOPE_KEY) || opts.sharedObjects?.has(obj)) {
    const entries = keys.map((k) => [k, encodeEnvelopeNode(source[k], opts, visited, nextRef)])
    return { [ENVELOPE_KEY]: { type: "escaped-object", id: refId, entries } }
  }
  for (const k of keys) {
    setOwn(out, k, encodeEnvelopeNode(source[k], opts, visited, nextRef))
  }
  return out
}

/**
 * Synchronously validate, snapshot, and prepare a JS value for storage inside
 * `IDBObjectStore.put()` / `add()` / `IDBCursor.update()`.
 */
export function prepareValueForStorage(
  value: unknown,
  opts: { binaryRoot?: string; allowMemoryHostObjects?: boolean } = {}
): PreparedValue {
  const allowMemoryHostObjects = opts.allowMemoryHostObjects ?? !opts.binaryRoot

  // Ultra-fast path for plain JSON records (95%+ of CogniaDB rows):
  // single pass validation + single JSON.stringify + JSON.parse clone.
  if (canUseFastJson(value, new Set())) {
    const json = JSON.stringify(value)
    const bytes = Buffer.from(json, "utf8")
    const encoded = { codec: VALUE_CODEC_JSON as StoredValueCodec, bytes }
    return {
      syncEncoded: encoded,
      needsAsync: false,
      snapshotValue: JSON.parse(json),
      encodeSync: () => encoded,
      encodeAsync: async () => encoded,
    }
  }

  const ctx: SnapshotContext = {
    binaryRoot: opts.binaryRoot,
    allowMemoryHostObjects,
    seen: new Map(),
    pendingBlobs: [],
    largeBinaries: [],
    hasSpecial: false,
  }
  const snapshotValue = snapshotAndValidate(value, ctx)
  const needsAsync =
    ctx.pendingBlobs.some((b) => !b.existingRef) ||
    (Boolean(opts.binaryRoot) && ctx.largeBinaries.length > 0)

  const encodeWithStaged = (
    binaryRoot: string | undefined,
    stagedBlobData?: Map<object, { fileRef?: string; bytes?: Uint8Array }>,
    stagedBufferRefs?: Map<ArrayBufferLike, string>
  ): { codec: StoredValueCodec; bytes: Uint8Array } => {
    const sharedObjects = new Set<object>()
    collectSharedObjects(snapshotValue, new Set(), sharedObjects)
    const encoded = encodeEnvelopeNode(
      snapshotValue,
      {
        binaryRoot,
        stagedBlobData,
        stagedBufferRefs,
        allowMemoryHostObjects,
        sharedObjects,
      },
      new Map(),
      { id: 1 }
    )
    return {
      codec: VALUE_CODEC_ENVELOPE,
      bytes: Buffer.from(JSON.stringify(encoded), "utf8"),
    }
  }

  return {
    needsAsync,
    snapshotValue,
    encodeSync(binaryRoot = opts.binaryRoot) {
      if (ctx.pendingBlobs.length > 0) {
        const blobData = new Map<object, { fileRef?: string; bytes?: Uint8Array }>()
        for (const item of ctx.pendingBlobs) {
          if (item.existingRef) {
            blobData.set(item.blob, { fileRef: item.existingRef })
          } else {
            throw new Error("Async Blob staging required before encoding.")
          }
        }
        return encodeWithStaged(binaryRoot, blobData)
      }
      return encodeWithStaged(binaryRoot)
    },
    async encodeAsync(binaryRoot = opts.binaryRoot) {
      const stagedBlobData = new Map<object, { fileRef?: string; bytes?: Uint8Array }>()
      for (const item of ctx.pendingBlobs) {
        if (item.existingRef) {
          stagedBlobData.set(item.blob, { fileRef: item.existingRef })
          continue
        }
        const bytes = await readBlobBytesAsync(item.blob)
        if (binaryRoot && bytes.byteLength > INLINE_BINARY_LIMIT) {
          const fileRef = await writeBinaryAsync(binaryRoot, bytes)
          knownBlobRefs.set(item.blob, { root: binaryRoot, fileRef, byteLength: bytes.byteLength })
          stagedBlobData.set(item.blob, { fileRef })
        } else {
          stagedBlobData.set(item.blob, { bytes })
        }
      }
      const stagedBufferRefs = new Map<ArrayBufferLike, string>()
      if (binaryRoot && ctx.largeBinaries.length > 0) {
        for (const bin of ctx.largeBinaries) {
          const fileRef = await writeBinaryAsync(binaryRoot, bin.bytes)
          stagedBufferRefs.set(bin.bytes.buffer, fileRef)
        }
      }
      return encodeWithStaged(binaryRoot, stagedBlobData, stagedBufferRefs)
    },
  }
}

function decodeBinaryPayload(
  data: Record<string, unknown>,
  binaryRoot?: string
): Uint8Array<ArrayBuffer> {
  if (typeof data.fileRef === "string") {
    if (!binaryRoot) {
      throw new Error(`Cannot decode binary fileRef ${data.fileRef} without binaryRoot`)
    }
    return readBinarySync(binaryRoot, data.fileRef, Number(data.byteLength))
  }
  if (Array.isArray(data.chunks)) {
    const parts = (data.chunks as string[]).map((chunk) => Buffer.from(chunk, "base64"))
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
    const out = new Uint8Array(new ArrayBuffer(total))
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.byteLength
    }
    return out
  }
  const buf = Buffer.from(String(data.base64 ?? ""), "base64")
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength))
  out.set(buf)
  return out
}

function attachJsdomBlobMethods(blob: Blob, bytes: Uint8Array<ArrayBuffer>): void {
  if (typeof blob.arrayBuffer !== "function") {
    Object.defineProperty(blob, "arrayBuffer", {
      configurable: true,
      value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    })
  }
  if (typeof blob.text !== "function") {
    Object.defineProperty(blob, "text", {
      configurable: true,
      value: async () => new TextDecoder().decode(bytes),
    })
  }
  if (typeof (blob as { bytes?: unknown }).bytes !== "function") {
    Object.defineProperty(blob, "bytes", {
      configurable: true,
      value: async () => new Uint8Array(bytes),
    })
  }
}

function decodeEnvelopeNode(
  node: unknown,
  binaryRoot: string | undefined,
  refs: Map<number, unknown>
): unknown {
  if (node === null || typeof node !== "object") return node
  if (Array.isArray(node)) {
    return node.map((item) => decodeEnvelopeNode(item, binaryRoot, refs))
  }
  const obj = node as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length === 1 && keys[0] === ENVELOPE_KEY) {
    const env = obj[ENVELOPE_KEY] as Record<string, unknown>
    const kind = env.type as string
    switch (kind) {
      case "undefined":
        return undefined
      case "ref":
        return refs.get(Number(env.id))
      case "host-object":
        return memoryHostObjects.get(Number(env.handleId))
      case "number": {
        const raw = env.value
        if (raw === "NaN") return Number.NaN
        if (raw === "Infinity") return Number.POSITIVE_INFINITY
        if (raw === "-Infinity") return Number.NEGATIVE_INFINITY
        if (raw === "-0") return -0
        return Number(raw)
      }
      case "bigint":
        return BigInt(String(env.value))
      case "date":
        return new Date(env.value === "NaN" ? Number.NaN : (env.value as string | number))
      case "regexp": {
        const re = new RegExp(String(env.source), String(env.flags ?? ""))
        if (typeof env.lastIndex === "number") re.lastIndex = env.lastIndex
        return re
      }
      case "boxed-boolean":
        return new Boolean(Boolean(env.value))
      case "boxed-number": {
        const raw = env.value
        if (raw === "NaN") return new Number(Number.NaN)
        if (raw === "Infinity") return new Number(Number.POSITIVE_INFINITY)
        if (raw === "-Infinity") return new Number(Number.NEGATIVE_INFINITY)
        if (raw === "-0") return new Number(-0)
        return new Number(Number(raw))
      }
      case "boxed-string":
        return new String(String(env.value))
      case "boxed-bigint":
        return Object(BigInt(String(env.value)))
      case "blob": {
        const bytes = decodeBinaryPayload(env, binaryRoot)
        const blob = new Blob([bytes], { type: String(env.mediaType ?? "") })
        attachJsdomBlobMethods(blob, bytes)
        if (binaryRoot && typeof env.fileRef === "string") {
          knownBlobRefs.set(blob, {
            root: binaryRoot,
            fileRef: env.fileRef,
            byteLength: bytes.byteLength,
          })
        }
        return blob
      }
      case "file": {
        const bytes = decodeBinaryPayload(env, binaryRoot)
        const file = new File([bytes], String(env.name ?? ""), {
          type: String(env.mediaType ?? ""),
          lastModified: typeof env.lastModified === "number" ? env.lastModified : Date.now(),
        })
        attachJsdomBlobMethods(file, bytes)
        if (binaryRoot && typeof env.fileRef === "string") {
          knownBlobRefs.set(file, {
            root: binaryRoot,
            fileRef: env.fileRef,
            byteLength: bytes.byteLength,
          })
        }
        return file
      }
      case "arraybuffer":
        return decodeBinaryPayload(env, binaryRoot).buffer
      case "dataview":
        return new DataView(decodeBinaryPayload(env, binaryRoot).buffer)
      case "map": {
        const map = new Map()
        if (typeof env.id === "number") refs.set(env.id, map)
        for (const [k, v] of env.entries as Array<[unknown, unknown]>) {
          map.set(decodeEnvelopeNode(k, binaryRoot, refs), decodeEnvelopeNode(v, binaryRoot, refs))
        }
        return map
      }
      case "set": {
        const set = new Set()
        if (typeof env.id === "number") refs.set(env.id, set)
        for (const item of env.values as unknown[]) {
          set.add(decodeEnvelopeNode(item, binaryRoot, refs))
        }
        return set
      }
      case "error": {
        const err = new Error(String(env.message ?? ""))
        err.name = String(env.name ?? "Error")
        if (typeof env.stack === "string") err.stack = env.stack
        if ("cause" in env) {
          ;(err as Error & { cause?: unknown }).cause = decodeEnvelopeNode(
            env.cause,
            binaryRoot,
            refs
          )
        }
        if (typeof env.id === "number") refs.set(env.id, err)
        return err
      }
      case "sparse-array": {
        const arr = new Array(Number(env.length))
        if (typeof env.id === "number") refs.set(env.id, arr)
        for (const [index, val] of env.entries as Array<[number, unknown]>) {
          arr[index] = decodeEnvelopeNode(val, binaryRoot, refs)
        }
        return arr
      }
      case "escaped-object": {
        const out: Record<string, unknown> = {}
        if (typeof env.id === "number") refs.set(env.id, out)
        for (const [k, v] of env.entries as Array<[string, unknown]>) {
          setOwn(out, k, decodeEnvelopeNode(v, binaryRoot, refs))
        }
        return out
      }
      default: {
        const Ctor = TYPED_ARRAY_MAP[kind]
        if (Ctor) {
          return new Ctor(decodeBinaryPayload(env, binaryRoot).buffer)
        }
        throw new Error(`Unsupported sqlite-indexeddb envelope type: ${kind}`)
      }
    }
  }

  const out: Record<string, unknown> = {}
  for (const k of keys) {
    setOwn(out, k, decodeEnvelopeNode(obj[k], binaryRoot, refs))
  }
  return out
}

/** Decode a stored SQLite row value BLOB back to a live JS value. */
export function decodeStoredValue(bytes: Uint8Array, codec: number, binaryRoot?: string): unknown {
  const jsonText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8")
  if (codec === VALUE_CODEC_JSON) {
    return JSON.parse(jsonText)
  }
  if (codec === VALUE_CODEC_ENVELOPE) {
    const parsed = JSON.parse(jsonText) as unknown
    return decodeEnvelopeNode(parsed, binaryRoot, new Map())
  }
  throw new Error(`Unsupported sqlite-indexeddb value codec: ${codec}`)
}

/** Extract all `fileRef` hashes referenced by an envelope-encoded value BLOB. */
export function collectBinaryRefsFromValue(
  bytes: Uint8Array,
  codec: number,
  into: Set<string>
): Set<string> {
  if (codec !== VALUE_CODEC_ENVELOPE) return into
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8")
  if (!text.includes('"fileRef"')) return into
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const rec = node as Record<string, unknown>
    const env = rec[ENVELOPE_KEY]
    if (env && typeof env === "object" && !Array.isArray(env)) {
      const ref = (env as Record<string, unknown>).fileRef
      if (typeof ref === "string") into.add(ref)
    }
    for (const v of Object.values(rec)) walk(v)
  }
  walk(JSON.parse(text))
  return into
}
