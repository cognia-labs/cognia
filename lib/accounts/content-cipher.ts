import { decodeBase64Url, encodeBase64Url } from "@/lib/share/encoding"
import { assertAccountId } from "@/lib/runtime/account-database-name"
import { isPluginDatabaseOf } from "@/lib/runtime/plugin-database-name"

export interface EncryptedContentEnvelope {
  version: 1
  algorithm: "AES-256-GCM"
  /**
   * The LocalProfile this row belongs to.
   *
   * Deliberately still `accountId` while everything around it says
   * `localAccountId` (ADR-0149): this key is written into every encrypted row
   * on disk and re-read by `lib/db/encrypted-content-middleware.ts`, so
   * renaming it is a data migration rather than a vocabulary fix. Rename it
   * only alongside one.
   */
  accountId: string
  iv: string
  ciphertext: string
}

export interface AccountContentCipherContract {
  readonly localAccountId: string
  readonly databaseName: string
  encrypt<T>(
    table: string,
    primaryKey: unknown,
    field: string,
    schemaVersion: number,
    value: T
  ): Promise<EncryptedContentEnvelope>
  decrypt<T>(
    table: string,
    primaryKey: unknown,
    field: string,
    schemaVersion: number,
    envelope: EncryptedContentEnvelope
  ): Promise<T>
  lock(): void
}

interface CachedDecryptedPayload {
  envelope: EncryptedContentEnvelope
  json: string
  bytes: number
  needsBinaryReviver: boolean
}

const SESSION_LIST_CACHE_MAX_ENTRIES = 2048
const SESSION_LIST_CACHE_MAX_BYTES = 8 * 1024 * 1024
const HOT_TABLE_CACHE_MAX_ENTRIES = 2048
const HOT_TABLE_CACHE_MAX_BYTES = 8 * 1024 * 1024

/**
 * Hot tables eligible for authenticated in-memory decryption caching.
 *
 * Every entry is strictly verified against `(aad, iv, ciphertext)` and cleared
 * synchronously in `lock()`. Bulk/large tables (`messages`, `artifacts`,
 * `agentTraces`, etc.) stay uncached to keep memory bounded.
 */
export const CACHED_DECRYPT_TABLES: ReadonlySet<string> = new Set([
  "sessionList",
  "settings",
  "projects",
  "sessions",
  "characters",
  "skills",
])

export function isCachedDecryptionTable(table: string): boolean {
  return CACHED_DECRYPT_TABLES.has(table)
}

interface PayloadLruPool {
  entries: Map<string, CachedDecryptedPayload>
  bytes: number
  readonly maxEntries: number
  readonly maxBytes: number
}

export class AccountContentCipher implements AccountContentCipherContract {
  private key: CryptoKey | null
  // Dedicated LRU pool for `sessionList` so heavier `sessions` / hot-table reads
  // cannot evict the sidebar projection working set, plus a sibling bounded pool
  // for the other whitelisted hot tables (`settings`, `projects`, `sessions`,
  // `characters`, `skills`).
  private readonly sessionListCache = new Map<string, CachedDecryptedPayload>()
  private readonly sessionListPool: PayloadLruPool
  private readonly hotTablePool: PayloadLruPool
  private readonly siblings = new Map<string, AccountContentCipher>()

  constructor(
    readonly localAccountId: string,
    readonly databaseName: string,
    key: CryptoKey
  ) {
    assertAccountId(localAccountId)
    if (!databaseName.startsWith(`cognia-account-${localAccountId}`)) {
      throw new Error("Content cipher database does not belong to the account.")
    }
    this.key = key
    this.sessionListPool = {
      entries: this.sessionListCache,
      bytes: 0,
      maxEntries: SESSION_LIST_CACHE_MAX_ENTRIES,
      maxBytes: SESSION_LIST_CACHE_MAX_BYTES,
    }
    this.hotTablePool = {
      entries: new Map<string, CachedDecryptedPayload>(),
      bytes: 0,
      maxEntries: HOT_TABLE_CACHE_MAX_ENTRIES,
      maxBytes: HOT_TABLE_CACHE_MAX_BYTES,
    }
  }

  static async fromRawKey(
    localAccountId: string,
    databaseName: string,
    rawKey: Uint8Array
  ): Promise<AccountContentCipher> {
    if (rawKey.length !== 32) throw new Error("Account content DEK must be 256 bits.")
    const key = await subtle().importKey(
      "raw",
      toBufferSource(rawKey),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    )
    return new AccountContentCipher(localAccountId, databaseName, key)
  }

  static createForTesting(
    localAccountId: string,
    databaseName: string
  ): Promise<AccountContentCipher> {
    if (process.env.NODE_ENV !== "test") throw new Error("Test cipher factory is test-only.")
    return AccountContentCipher.fromRawKey(localAccountId, databaseName, randomBytes(32))
  }

  async encrypt<T>(
    table: string,
    primaryKey: unknown,
    field: string,
    schemaVersion: number,
    value: T
  ): Promise<EncryptedContentEnvelope> {
    const key = this.requireKey()
    const iv = randomBytes(12)
    const plaintext = new TextEncoder().encode(JSON.stringify(value, encodeBinary))
    try {
      const ciphertext = await subtle().encrypt(
        {
          name: "AES-GCM",
          iv: toBufferSource(iv),
          additionalData: toBufferSource(
            contentAad(this.databaseName, table, primaryKey, field, schemaVersion)
          ),
        },
        key,
        toBufferSource(plaintext)
      )
      return {
        version: 1,
        algorithm: "AES-256-GCM",
        accountId: this.localAccountId,
        iv: encodeBase64Url(iv),
        ciphertext: encodeBase64Url(new Uint8Array(ciphertext)),
      }
    } finally {
      plaintext.fill(0)
      iv.fill(0)
    }
  }

  async decrypt<T>(
    table: string,
    primaryKey: unknown,
    field: string,
    schemaVersion: number,
    envelope: EncryptedContentEnvelope
  ): Promise<T> {
    const { key, aad, captured } = this.prepareDecryption(
      table,
      primaryKey,
      field,
      schemaVersion,
      envelope
    )
    const cached = this.cachedDecryption<T>(table, field, aad, captured)
    if (cached) return cached.value
    const plaintext = await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: toBufferSource(decodeBase64Url(captured.iv)),
        additionalData: toBufferSource(new TextEncoder().encode(aad)),
      },
      key,
      toBufferSource(decodeBase64Url(captured.ciphertext))
    )
    try {
      if (this.key !== key) throw new Error("Account content cipher is locked.")
      const json = new TextDecoder().decode(plaintext)
      const value = JSON.parse(json, reviveBinary) as T
      const pool = this.cachePoolFor(table, field)
      if (pool) {
        this.cachePayload(pool, aad, captured, json)
      }
      return value
    } finally {
      new Uint8Array(plaintext).fill(0)
    }
  }

  /** An authenticated cache hit needs neither WebCrypto nor a transaction hold. */
  getCachedDecrypted<T>(
    table: string,
    primaryKey: unknown,
    field: string,
    schemaVersion: number,
    envelope: EncryptedContentEnvelope
  ): { value: T } | undefined {
    const { aad, captured } = this.prepareDecryption(
      table,
      primaryKey,
      field,
      schemaVersion,
      envelope
    )
    return this.cachedDecryption<T>(table, field, aad, captured)
  }

  private prepareDecryption(
    table: string,
    primaryKey: unknown,
    field: string,
    schemaVersion: number,
    envelope: EncryptedContentEnvelope
  ) {
    // Capture the authenticated envelope before awaiting crypto: callers may
    // reuse or mutate their row object while the operation is in flight.
    const captured: EncryptedContentEnvelope = {
      version: envelope.version,
      algorithm: envelope.algorithm,
      accountId: envelope.accountId,
      iv: envelope.iv,
      ciphertext: envelope.ciphertext,
    }
    if (captured.accountId !== this.localAccountId) {
      throw new Error("Encrypted content belongs to another account.")
    }
    if (captured.version !== 1 || captured.algorithm !== "AES-256-GCM") {
      throw new Error("Encrypted content envelope is incompatible.")
    }
    const key = this.requireKey()
    const aad = contentAadText(this.databaseName, table, primaryKey, field, schemaVersion)
    return { key, aad, captured }
  }

  private cachePoolFor(table: string, field: string): PayloadLruPool | undefined {
    if (field !== "payload") return undefined
    if (table === "sessionList") return this.sessionListPool
    if (CACHED_DECRYPT_TABLES.has(table)) return this.hotTablePool
    return undefined
  }

  private cachedDecryption<T>(
    table: string,
    field: string,
    aad: string,
    captured: EncryptedContentEnvelope
  ): { value: T } | undefined {
    const pool = this.cachePoolFor(table, field)
    const cached = pool?.entries.get(aad)
    if (
      pool &&
      cached &&
      cached.envelope.iv === captured.iv &&
      cached.envelope.ciphertext === captured.ciphertext
    ) {
      pool.entries.delete(aad)
      pool.entries.set(aad, cached)
      // Parse afresh to preserve the existing object and binary ownership
      // contract. Indexed metadata is still read and merged by the middleware.
      return {
        value: JSON.parse(cached.json, cached.needsBinaryReviver ? reviveBinary : undefined) as T,
      }
    }
    return undefined
  }

  /**
   * Derive a sibling cipher bound to `siblingDatabaseName` sharing this
   * cipher's non-extractable AES-256-GCM CryptoKey. Strictly scoped to
   * `${this.databaseName}-*`. Locking this parent cipher synchronously locks
   * every derived sibling and clears its caches.
   */
  deriveSiblingCipher(siblingDatabaseName: string): AccountContentCipher {
    if (!siblingDatabaseName.startsWith(`${this.databaseName}-`)) {
      throw new Error(
        `Sibling database "${siblingDatabaseName}" does not belong to "${this.databaseName}".`
      )
    }
    const existing = this.siblings.get(siblingDatabaseName)
    if (existing) {
      this.requireKey()
      return existing
    }
    const key = this.requireKey()
    const sibling = new AccountContentCipher(this.localAccountId, siblingDatabaseName, key)
    this.siblings.set(siblingDatabaseName, sibling)
    return sibling
  }

  lock(): void {
    this.key = null
    this.sessionListPool.entries.clear()
    this.sessionListPool.bytes = 0
    this.hotTablePool.entries.clear()
    this.hotTablePool.bytes = 0
    for (const sibling of this.siblings.values()) sibling.lock()
    this.siblings.clear()
  }

  private cachePayload(
    pool: PayloadLruPool,
    aad: string,
    envelope: EncryptedContentEnvelope,
    json: string
  ): void {
    const previous = pool.entries.get(aad)
    if (previous) {
      pool.entries.delete(aad)
      pool.bytes -= previous.bytes
    }
    // Account for all retained strings at their UTF-16 upper bound. The entry
    // cap separately bounds object overhead, including tiny payloads.
    const bytes =
      2 *
      (aad.length +
        envelope.accountId.length +
        envelope.algorithm.length +
        envelope.iv.length +
        envelope.ciphertext.length +
        json.length)
    if (bytes > pool.maxBytes) return
    while (pool.entries.size >= pool.maxEntries || pool.bytes + bytes > pool.maxBytes) {
      const oldest = pool.entries.entries().next().value!
      pool.entries.delete(oldest[0])
      pool.bytes -= oldest[1].bytes
    }
    // Escapes may spell the binary tag without its literal key, so any escape
    // conservatively keeps the reviver. Ordinary JSON needs no tree walk.
    const needsBinaryReviver = json.includes("\\") || json.includes('"$cogniaBytes"')
    pool.entries.set(aad, { envelope, json, bytes, needsBinaryReviver })
    pool.bytes += bytes
  }

  private requireKey(): CryptoKey {
    if (!this.key) throw new Error("Account content cipher is locked.")
    return this.key
  }
}

let activeContentCipher: AccountContentCipher | null = null

export function activateAccountContentCipher(cipher: AccountContentCipher): void {
  activeContentCipher?.lock()
  activeContentCipher = cipher
}

export function getActiveAccountContentCipher(databaseName: string): AccountContentCipher | null {
  if (!activeContentCipher) return null
  if (activeContentCipher.databaseName === databaseName) return activeContentCipher
  if (isPluginDatabaseOf(databaseName, activeContentCipher.databaseName)) {
    return activeContentCipher.deriveSiblingCipher(databaseName)
  }
  return null
}

export function lockAccountContentCipher(): void {
  activeContentCipher?.lock()
  activeContentCipher = null
}

export function __resetAccountContentCipherForTesting(): void {
  lockAccountContentCipher()
}

function contentAad(
  databaseName: string,
  table: string,
  primaryKey: unknown,
  field: string,
  schemaVersion: number
): Uint8Array {
  return new TextEncoder().encode(
    contentAadText(databaseName, table, primaryKey, field, schemaVersion)
  )
}

function contentAadText(
  databaseName: string,
  table: string,
  primaryKey: unknown,
  field: string,
  schemaVersion: number
): string {
  if (!table.trim() || !field.trim() || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
    throw new Error("Content encryption coordinates are invalid.")
  }
  return JSON.stringify(["cognia-content", databaseName, table, primaryKey, field, schemaVersion])
}

/**
 * Tag for a `Uint8Array` inside an encrypted payload. Plain `JSON.stringify`
 * turns a typed array into `{"0":35,"1":32,…}`, which read back as an object:
 * a composer draft's staged file bytes (`chatDrafts.attachments[].bytes`) came
 * back as `[object Object]`, 15 bytes of nothing. Bytes are carried as
 * base64url under this single-key tag instead and revived on decrypt. Rows
 * written before this carried the corrupted object form; those still parse as
 * the object they always were.
 *
 * Blobs remain unsupported in encrypted payloads (they cannot be read
 * synchronously); tables that hold Blobs are not `encrypted-content`.
 */
export const ENCRYPTED_BYTES_TAG = "$cogniaBytes"

function encodeBinary(_key: string, value: unknown): unknown {
  if (value instanceof Uint8Array) return { [ENCRYPTED_BYTES_TAG]: encodeBase64Url(value) }
  return value
}

function reviveBinary(_key: string, value: unknown): unknown {
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)[ENCRYPTED_BYTES_TAG] === "string" &&
    Object.keys(value).length === 1
  ) {
    return decodeBase64Url((value as Record<string, string>)[ENCRYPTED_BYTES_TAG]!)
  }
  return value
}

function randomBytes(length: number): Uint8Array {
  if (!globalThis.crypto?.getRandomValues) throw new Error("Secure random source is required.")
  return globalThis.crypto.getRandomValues(new Uint8Array(length))
}

function subtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) throw new Error("Web Crypto API is required.")
  return globalThis.crypto.subtle
}

function toBufferSource(bytes: Uint8Array): BufferSource {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}
