import Dexie, {
  type DBCore,
  type DBCoreAddRequest,
  type DBCoreCursor,
  type DBCoreMutateRequest,
  type DBCorePutRequest,
  type DBCoreTable,
  type Middleware,
} from "dexie"

import {
  getActiveAccountContentCipher,
  isCachedDecryptionTable,
  type AccountContentCipherContract,
  type EncryptedContentEnvelope,
} from "@/lib/accounts/content-cipher"
import { policyForTable } from "@/lib/data-governance/table-catalog"

export const CONTENT_ENCRYPTION_SCHEMA_VERSION = 1
export const ENCRYPTED_CONTENT_FIELD = "__cogniaEncryptedContent"

export interface EncryptedContentMiddlewareOptions {
  /** Override which tables encrypt at rest. Defaults to `policyForTable(name)?.contentProtection === "encrypted-content"`. */
  shouldEncryptTable?: (tableName: string) => boolean
}

// Give projection caches a lifetime tied to the unlocked cipher without
// exposing the cipher itself outside the encryption middleware.
const cacheKeys = new WeakMap<object, object>()

export function activeContentCacheKey(databaseName: string): object | null {
  const cipher = getActiveAccountContentCipher(databaseName)
  if (!cipher) return null
  let key = cacheKeys.get(cipher)
  if (!key) {
    key = {}
    cacheKeys.set(cipher, key)
  }
  return key
}

type StoredEncryptedRow = Record<string, unknown> & {
  [ENCRYPTED_CONTENT_FIELD]: EncryptedContentEnvelope
}

export function createEncryptedContentMiddleware(
  databaseName: string,
  options?: EncryptedContentMiddlewareOptions
): Middleware<DBCore> {
  const shouldEncrypt =
    options?.shouldEncryptTable ??
    ((tableName: string) => policyForTable(tableName)?.contentProtection === "encrypted-content")
  return {
    stack: "dbcore",
    name: "AccountEncryptedContentMiddleware",
    level: 2,
    create: (down) => ({
      ...down,
      table: (tableName) => {
        const table = down.table(tableName)
        if (!shouldEncrypt(tableName)) return table
        return encryptedTable(databaseName, table)
      },
    }),
  }
}

/**
 * Decrypt a raw stored row using `cipher` and an explicit `primaryKey`.
 *
 * Exported for zero-reopen native IDB cursor cutover (`legacy-cutover.ts`),
 * where rows are streamed directly from `IDBObjectStore.openCursor()` and
 * outbound or auto-increment primary keys come from `cursor.primaryKey`.
 */
export async function decryptStoredRow(
  cipher: AccountContentCipherContract,
  tableName: string,
  row: unknown,
  primaryKey: unknown
): Promise<unknown> {
  if (!isRecord(row)) return row
  const envelope = row[ENCRYPTED_CONTENT_FIELD]
  if (!isEncryptedEnvelope(envelope)) return row
  const payload = await cipher.decrypt<Record<string, unknown>>(
    tableName,
    primaryKey,
    "payload",
    CONTENT_ENCRYPTION_SCHEMA_VERSION,
    envelope
  )
  const metadata = { ...row }
  delete metadata[ENCRYPTED_CONTENT_FIELD]
  return preserveHiddenSyncRevision(row, { ...metadata, ...payload })
}

/**
 * Hold the surrounding IndexedDB transaction open across a WebCrypto await.
 *
 * `Dexie.waitFor` is the only mechanism for that, and it cannot be called
 * unconditionally. It establishes the hold by issuing a dummy
 * `idbtrans.objectStore(storeNames[0]).get(-Infinity)`, re-armed on every
 * event-loop turn until the promise settles — and `objectStore()` on a
 * transaction that has already committed throws, synchronously, out of
 * whichever method asked for the hold:
 *
 *     InvalidStateError: Failed to execute 'objectStore' on 'IDBTransaction':
 *     The transaction has finished.
 *
 * That is reachable from ordinary reads, because this layer cannot assume the
 * call below it touched IndexedDB at all. Dexie's own cache middleware sits
 * UNDER this one (level 0 against level 2) and answers a repeated query from an
 * entry that may still be in flight from another zone. Awaiting that entry
 * resolves in a later task, no request was ever issued on this transaction to
 * keep it alive, and it has committed by the time control comes back here —
 * while Dexie's own `active` flag, cleared by the transaction's `complete`
 * EVENT, can still say otherwise. So the failure cannot be predicted; it can
 * only be caught.
 *
 * Falling back to the bare promise is not "failing open". The rows have already
 * been read out of IndexedDB and decrypting them is pure computation that needs
 * no transaction, so the read is correct either way. What the hold buys is the
 * CALLER's next operation in the same transaction — and a transaction that has
 * already finished cannot offer that whatever this layer does. The caller then
 * gets Dexie's own `TransactionInactiveError` / `PrematureCommitError`, which
 * name the real problem, instead of an `InvalidStateError` pointing at a line
 * of decryption code that did nothing wrong.
 *
 * Cursor iteration needs further requests. Fail the cursor immediately when
 * the transaction is already closed so that its start promise settles.
 */
function holdNow<T>(work: Promise<T>, cursor?: DBCoreCursor): Promise<T> {
  try {
    return Dexie.waitFor(work)
  } catch (error) {
    cursor?.fail(error instanceof Error ? error : new Error(String(error)))
    return work
  }
}

/**
 * One step of a request, continued with `.then()` and never with `await`.
 *
 * Dexie follows a native `await` by counting the ones it still expects and
 * re-entering the zone for up to a hundred microtasks per outstanding one. A
 * request implemented as an async function ends without ever taking its last
 * one off, so the zone of its transaction kept coming back after the caller had
 * its rows. Whatever ran in those microtasks joined that transaction: an
 * unrelated read failed with `NotFoundError` (its table was not in scope) or
 * `TransactionInactiveError` (it was already over). A Dexie promise keeps its
 * listeners' zone itself and leaves no count behind.
 */
function step<T>(run: () => T | PromiseLike<T>): Promise<T> {
  return new Dexie.Promise<T>((resolve) => resolve(run()))
}

// Dexie can start a new waitFor spin before the previous one has delivered
// its last resolution, replacing the transaction's pending callback queue.
// Keep WebCrypto parallel and acquire each hold from the prior IDB callback.
const holds = new WeakMap<IDBTransaction, Promise<void>>()

function holdTransaction<T>(work: Promise<T>, cursor?: DBCoreCursor): Promise<T> {
  const transaction = Dexie.currentTransaction?.idbtrans
  if (!transaction) return holdNow(work, cursor)
  const prior = holds.get(transaction)
  let result: Promise<T>
  if (prior) {
    // Observe a rejection immediately, including while another hold is active.
    const outcome = work.then(
      (value) => ({ value }),
      (error) => ({ error })
    )
    result = prior
      .then(() => holdNow(outcome, cursor))
      .then((settled) => {
        if ("error" in settled) throw settled.error
        return settled.value
      })
  } else {
    result = holdNow(work, cursor)
  }
  const release = () => {
    if (holds.get(transaction) === done) holds.delete(transaction)
  }
  const done = result.then(release, release)
  holds.set(transaction, done)
  return result
}

function preserveHiddenSyncRevision(
  source: Record<string, unknown>,
  target: Record<string, unknown>
): Record<string, unknown> {
  if (
    Object.prototype.hasOwnProperty.call(source, "syncRevision") &&
    !Object.prototype.propertyIsEnumerable.call(source, "syncRevision")
  ) {
    Object.defineProperty(target, "syncRevision", {
      value: source.syncRevision,
      enumerable: false,
      configurable: true,
      writable: true,
    })
  }
  return target
}

function requireContentCipher(databaseName: string) {
  const active = getActiveAccountContentCipher(databaseName)
  if (!active) throw new Error(`Account content cipher is locked for ${databaseName}.`)
  return active
}

export function decryptStoredIdPage(
  store: IDBObjectStore,
  rows: readonly { id: IDBValidKey }[]
): Promise<unknown[]> {
  const cipher = requireContentCipher(store.transaction.db.name)
  return holdTransaction(
    Promise.all(rows.map((row) => decryptStoredRow(cipher, store.name, row, row.id)))
  )
}

function encryptedTable(databaseName: string, table: DBCoreTable): DBCoreTable {
  const indexedRoots = indexedPropertyRoots(table)
  const cipher = () => requireContentCipher(databaseName)

  const decryptRow = async (row: unknown, explicitKey?: unknown): Promise<unknown> => {
    if (!isRecord(row)) return row
    if (!isEncryptedEnvelope(row[ENCRYPTED_CONTENT_FIELD])) return row
    const primaryKey = explicitKey ?? table.schema.primaryKey.extractKey?.(row)
    return decryptStoredRow(cipher(), table.name, row, primaryKey)
  }

  const cachedTable = isCachedDecryptionTable(table.name)

  const cachedRow = (row: unknown, explicitKey?: unknown): unknown => {
    if (!cachedTable || !isRecord(row)) return undefined
    const envelope = row[ENCRYPTED_CONTENT_FIELD]
    if (!isEncryptedEnvelope(envelope)) return undefined
    const cached = cipher().getCachedDecrypted<Record<string, unknown>>(
      table.name,
      explicitKey ?? table.schema.primaryKey.extractKey?.(row),
      "payload",
      CONTENT_ENCRYPTION_SCHEMA_VERSION,
      envelope
    )
    if (!cached) return undefined
    const metadata = { ...row }
    delete metadata[ENCRYPTED_CONTENT_FIELD]
    return preserveHiddenSyncRevision(row, { ...metadata, ...cached.value })
  }

  const decryptRows = (rows: unknown[], keys?: unknown[]): unknown[] | Promise<unknown[]> => {
    if (!rows.some(carriesEnvelope)) return rows
    if (!cachedTable) {
      return holdTransaction(Promise.all(rows.map((row, index) => decryptRow(row, keys?.[index]))))
    }
    const result = rows.slice()
    const missing: number[] = []
    // Probe every cache entry before starting async work. A validation error
    // must not leave already-started decryptions without a transaction hold.
    rows.forEach((row, index) => {
      if (!carriesEnvelope(row)) return
      const cached = cachedRow(row, keys?.[index])
      if (cached === undefined) missing.push(index)
      else result[index] = cached
    })
    if (!missing.length) return result
    return holdTransaction(
      Promise.all(
        missing.map((index) =>
          decryptRow(rows[index], keys?.[index]).then((value) => {
            result[index] = value
          })
        )
      ).then(() => result)
    )
  }

  const encryptRow = async (row: unknown, explicitKey?: unknown): Promise<unknown> => {
    if (!isRecord(row)) return row
    const primaryKey = explicitKey ?? table.schema.primaryKey.extractKey?.(row)
    if (primaryKey === undefined || primaryKey === null) {
      throw new Error(`Encrypted table ${table.name} requires a primary key before persistence.`)
    }
    const metadata: Record<string, unknown> = {}
    const payload: Record<string, unknown> = {}
    for (const [field, value] of Object.entries(row)) {
      if (field === ENCRYPTED_CONTENT_FIELD) continue
      if (indexedRoots.has(field) || isQueryableMetadataField(field)) metadata[field] = value
      else payload[field] = value
    }
    metadata[ENCRYPTED_CONTENT_FIELD] = await cipher().encrypt(
      table.name,
      primaryKey,
      "payload",
      CONTENT_ENCRYPTION_SCHEMA_VERSION,
      payload
    )
    return metadata as StoredEncryptedRow
  }

  /** The rows of a write with the auto-increment keys it still lacks filled in. */
  const withPrimaryKeys = (
    request: DBCoreAddRequest | DBCorePutRequest
  ): Promise<{ values: readonly unknown[]; keys: unknown[] | undefined }> => {
    const { values, keys } = request
    const primaryKey = table.schema.primaryKey
    if (!primaryKey.autoIncrement) return step(() => ({ values, keys }))
    const keyOf = (value: unknown, index: number) => keys?.[index] ?? primaryKey.extractKey?.(value)
    const needsKey = values.map((value, index) => (keyOf(value, index) ?? null) === null)
    if (!needsKey.some(Boolean)) return step(() => ({ values, keys }))
    // Restrict reverse cursor to finite numeric keys (`RangeType.Range`)
    // so a non-numeric key (string/Date/Array) cannot sort above numbers
    // and reset `maxKey` to 0.
    return step(() =>
      table.openCursor({
        trans: request.trans,
        query: {
          index: primaryKey,
          range: {
            type: 2 as const,
            lower: 0,
            lowerOpen: false,
            upper: Number.MAX_SAFE_INTEGER,
            upperOpen: false,
          },
        },
        reverse: true,
        values: false,
      })
    ).then((lastCursor) => {
      let maxKey =
        typeof lastCursor?.primaryKey === "number" &&
        Number.isSafeInteger(lastCursor.primaryKey) &&
        lastCursor.primaryKey >= 0
          ? lastCursor.primaryKey
          : 0
      values.forEach((value, index) => {
        const existing = keyOf(value, index)
        if (typeof existing === "number" && Number.isSafeInteger(existing) && existing > maxKey) {
          maxKey = existing
        }
      })
      const keyPath = primaryKey.keyPath
      if (typeof keyPath === "string") {
        return {
          keys,
          values: values.map((value, index) => {
            if (!needsKey[index] || !isRecord(value)) return value
            const cloned = { ...value }
            Dexie.setByKeyPath(cloned, keyPath, ++maxKey)
            return cloned
          }),
        }
      }
      if (keyPath !== null) return { values, keys }
      const nextKeys = keys ? keys.slice() : new Array(values.length)
      for (let index = 0; index < values.length; index += 1) {
        if (needsKey[index]) nextKeys[index] = ++maxKey
      }
      return { values, keys: nextKeys }
    })
  }

  return {
    ...table,
    mutate: (request: DBCoreMutateRequest) =>
      step(() => {
        cipher()
        if (request.type !== "add" && request.type !== "put") return table.mutate(request)
        const forwarded = { ...request }
        // `criteria`, `upsert` and `isAdditionalChunk` are deliberately kept: they
        // describe the write, they do not carry row data. `changeSpec` / `updates`
        // do, and only `values` passes through `encryptRow`, so a layer that
        // honoured the patch instead would write the plaintext fields it names
        // next to the ciphertext envelope. Dexie attaches one to every
        // `update()` / `modify()` / `upsert()` / `bulkUpdate()` write.
        if (forwarded.type === "put") {
          delete forwarded.changeSpec
          delete forwarded.updates
        }
        // An empty `values` array is a legitimate no-op write: a `bulkPut([])` from
        // a drain that claimed nothing, or a `modify()` whose range matched no rows
        // (Dexie still issues the latter, carrying only its criteria).
        if (request.values.length === 0) return table.mutate(forwarded)
        return withPrimaryKeys(request)
          .then(({ values, keys }) => {
            if (keys !== request.keys) forwarded.keys = keys
            return holdTransaction(
              Promise.all(values.map((value, index) => encryptRow(value, keys?.[index])))
            )
          })
          .then((values) => table.mutate({ ...forwarded, values }))
      }),
    // Every decryption below waits for WebCrypto, a native promise Dexie does not
    // own. Inside a transaction (a `modify()`/`update()` read-modify-write, or
    // any read the caller wrapped in `db.transaction()`) waiting for it directly
    // lets the IndexedDB transaction go inactive and the following write fails
    // with InvalidStateError. `holdTransaction` keeps it open — see its own
    // note for why it is not simply `Dexie.waitFor`.
    //
    // The hold is not free: it arms a 60s timer and, inside a transaction,
    // spins a keep-alive `get` against the store on every event-loop turn until
    // the promise settles. So it is applied only when a row actually carries an
    // envelope. A miss, or a row written before encryption, decrypts to itself
    // and is returned without ever suspending. Authenticated session-list cache
    // hits also stay synchronous; only uncached ciphertext needs the hold.
    get: (request) =>
      step(() => {
        cipher()
        return table.get(request)
      }).then((row) => {
        if (!carriesEnvelope(row)) return row
        const cached = cachedRow(row, request.key)
        if (cached !== undefined) return cached
        return holdTransaction(decryptRow(row, request.key))
      }),
    getMany: (request) =>
      step(() => {
        cipher()
        const transaction = Dexie.currentTransaction
        if (
          table.name !== "sessionList" ||
          request.keys.length < 128 ||
          request.cache ||
          !transaction?.explicit ||
          transaction.idbtrans !== request.trans ||
          table.schema.primaryKey.keyPath !== "id" ||
          !request.keys.every((key) => typeof key === "string")
        ) {
          return table.getMany(request)
        }
        const requested = new Set(request.keys)
        // Keep duplicates on native per-key reads so plaintext and indexed
        // objects retain their independent structured-clone ownership.
        if (requested.size !== request.keys.length) return table.getMany(request)
        const query = {
          index: table.schema.primaryKey,
          range: { type: 3 as const, lower: undefined, upper: undefined },
        }
        return step(() => table.count({ trans: request.trans, query })).then((count) => {
          if (count > requested.size * 2) return table.getMany(request)
          // Explicit transactions bypass Dexie's shared query-result cache.
          // The density guard bounds extra raw reads; only requested rows
          // reach decryption, so corrupt orphan projections remain ignored.
          return step(() => table.query({ trans: request.trans, query, values: true })).then(
            ({ result }) => {
              const byId = new Map(
                result.filter((row) => requested.has(row.id)).map((row) => [row.id, row])
              )
              return request.keys.map((key) => byId.get(key))
            }
          )
        })
      }).then((rows) => decryptRows(rows, request.keys)),
    query: (request) =>
      step(() => {
        cipher()
        return table.query(request)
      }).then((response) =>
        request.values === false
          ? response
          : step(() => decryptRows(response.result)).then((result) => ({ ...response, result }))
      ),
    openCursor: (request) =>
      step(() => {
        cipher()
        return table.openCursor(request)
      }).then((cursor) => (cursor ? wrapCursor(cursor, table.name, decryptRow) : null)),
    count(request) {
      cipher()
      return table.count(request)
    },
  }
}

/**
 * Whether a stored row has content to decrypt.
 *
 * The gate in front of `Dexie.waitFor` on the read paths. Deliberately the same
 * predicate `decryptRow` uses to decide it has nothing to do, so "skipped the
 * wait" and "returned the row unchanged" can never disagree.
 */
function carriesEnvelope(row: unknown): boolean {
  return isRecord(row) && isEncryptedEnvelope(row[ENCRYPTED_CONTENT_FIELD])
}

/**
 * The IndexedDB transaction under a DBCore cursor, when there is one.
 *
 * Dexie's IndexedDB core stamps the native `IDBTransaction` onto every cursor
 * it opens (`cursor.trans = trans`). The DBCore type only promises `abort()`,
 * so this checks for the one method the keep-alive below needs rather than
 * trusting a cast: a core that is not IndexedDB-backed simply gets no bridge.
 */
function nativeTransactionOf(cursor: DBCoreCursor): IDBTransaction | null {
  const trans = cursor.trans as unknown
  if (
    typeof trans === "object" &&
    trans !== null &&
    typeof (trans as IDBTransaction).objectStore === "function"
  ) {
    return trans as IDBTransaction
  }
  return null
}

/**
 * Deliver a decrypted cursor row back to Dexie from inside an ACTIVE window of
 * the cursor's own IndexedDB transaction.
 *
 * Decryption is WebCrypto, which settles in a later task. A transaction is only
 * active while one of its request events is being dispatched (and the
 * microtasks that follow it), so resuming iteration straight from the
 * decryption promise calls `IDBCursor.continue()` on an inactive transaction:
 *
 *     TransactionInactiveError: Failed to execute 'continue' on 'IDBCursor':
 *     The transaction is not active.
 *
 * That is what failed every cursor-driven read of an encrypted table on a real
 * engine — `anyOf()`, `filter()`, `each()`, `modify()` over a non-plain range —
 * so deleting a conversation (its cascade reads `sessions` with `anyOf`)
 * rolled back. Plaintext rows never showed it: an async function that awaits
 * nothing settles in a microtask of the same task, while the transaction is
 * still active, which is why data written before encryption (most desktop
 * installs) iterated fine and a fresh encrypted profile (the phone) did not.
 * fake-indexeddb never deactivates a transaction between tasks, so the jest
 * suite could not see it either.
 *
 * The whole-iteration `Dexie.waitFor` hold keeps the transaction from
 * COMMITTING, but it cannot make it active for us: its keep-alive only drains
 * Dexie's own private wait queue. So each encrypted row runs its own
 * keep-alive, the same trick Dexie uses — a no-op `get(-Infinity)` re-issued
 * from its own success event until the decryption settles — and hands the row
 * to Dexie from inside that success event, where `continue()` is legal. The
 * keep-alive is bound to the cursor's own `IDBTransaction`, never to whichever
 * transaction Dexie's zone happens to name at that moment, so concurrent
 * queries cannot cross-wire (the reason the whole-iteration hold is taken only
 * once, in `start()`).
 */
function deliverInActiveTransaction(
  cursor: DBCoreCursor,
  storeName: string,
  decrypted: Promise<unknown>,
  deliver: (value: unknown) => void
): void {
  const fail = (error: unknown) =>
    cursor.fail(error instanceof Error ? error : new Error(String(error)))
  const idbtrans = nativeTransactionOf(cursor)
  if (!idbtrans) {
    // Not IndexedDB underneath: nothing to keep active, deliver as it settles.
    decrypted.then(deliver, fail)
    return
  }
  let settled: { ok: true; value: unknown } | { ok: false; error: unknown } | null = null
  decrypted.then(
    (value) => {
      settled = { ok: true, value }
    },
    (error: unknown) => {
      settled = { ok: false, error }
    }
  )
  let store: IDBObjectStore
  try {
    // Still inside the cursor's own success event, so the transaction is
    // active and this cannot throw unless the transaction is already gone.
    store = idbtrans.objectStore(storeName)
  } catch (error) {
    fail(error)
    return
  }
  const spin = () => {
    const outcome = settled
    if (outcome) {
      if (outcome.ok) deliver(outcome.value)
      else fail(outcome.error)
      return
    }
    let keepAlive: IDBRequest
    try {
      keepAlive = store.get(-Infinity)
    } catch (error) {
      fail(error)
      return
    }
    keepAlive.onsuccess = spin
    keepAlive.onerror = () =>
      fail(keepAlive.error ?? new Error("Cursor keep-alive request failed."))
  }
  spin()
}

function wrapCursor(
  cursor: DBCoreCursor,
  storeName: string,
  decryptRow: (row: unknown, explicitKey?: unknown) => Promise<unknown>
): DBCoreCursor {
  let currentValue: unknown
  const wrapper: DBCoreCursor = Object.create(cursor, {
    value: { get: () => currentValue },
    key: { get: () => cursor.key },
    primaryKey: { get: () => cursor.primaryKey },
    done: { get: () => cursor.done },
    trans: { get: () => cursor.trans },
    continue: { value: (key?: unknown) => cursor.continue(key) },
    continuePrimaryKey: {
      value: (key: unknown, primaryKey: unknown) => cursor.continuePrimaryKey(key, primaryKey),
    },
    advance: { value: (count: number) => cursor.advance(count) },
    stop: { value: (value?: unknown) => cursor.stop(value) },
    fail: { value: (error: Error) => cursor.fail(error) },
    start: {
      value: (callback: () => void) => {
        // Hold once, while start() still runs in the caller's transaction
        // scope. Later native cursor callbacks can run in another concurrent
        // query's scope; acquiring per-row holds there can deadlock the queries.
        const work = cursor.start(() => {
          const raw = cursor.value
          if (!carriesEnvelope(raw)) {
            // Nothing to decrypt: stay synchronous inside the native event, as
            // an unwrapped cursor would. The underlying start() already routes
            // a throwing callback into cursor.fail().
            currentValue = raw
            callback()
            return
          }
          deliverInActiveTransaction(
            cursor,
            storeName,
            decryptRow(raw, cursor.primaryKey),
            (value) => {
              currentValue = value
              try {
                callback()
              } catch (error) {
                cursor.fail(error instanceof Error ? error : new Error(String(error)))
              }
            }
          )
        })
        return holdTransaction(work, cursor)
      },
    },
    next: {
      value: () => {
        let seen = 1
        return wrapper
          .start(() => (seen-- ? wrapper.continue() : wrapper.stop()))
          .then(() => wrapper)
      },
    },
  }) as DBCoreCursor
  return wrapper
}

function indexedPropertyRoots(table: DBCoreTable): Set<string> {
  const roots = new Set<string>()
  for (const index of [table.schema.primaryKey, ...table.schema.indexes]) {
    const paths = typeof index.keyPath === "string" ? [index.keyPath] : index.keyPath
    if (!paths) continue
    for (const path of paths) roots.add(path.split(".", 1)[0]!)
  }
  return roots
}

function isQueryableMetadataField(field: string): boolean {
  return (
    field === "id" ||
    field === "scope" ||
    field === "status" ||
    field.endsWith("Id") ||
    field.endsWith("At") ||
    field.endsWith("Count") ||
    field === "version"
  )
}

function isEncryptedEnvelope(value: unknown): value is EncryptedContentEnvelope {
  if (!isRecord(value)) return false
  return (
    value.version === 1 &&
    value.algorithm === "AES-256-GCM" &&
    typeof value.accountId === "string" &&
    typeof value.iv === "string" &&
    typeof value.ciphertext === "string"
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
