/**
 * Dexie → durability capture: turn every committed Dexie transaction into one
 * {@link DurabilityCommit}.
 *
 * Where the commit point is, and why:
 *
 * IndexedDB transactions auto-commit; there is no hook that can `await` between
 * "the store accepted the writes" and "the caller's promise resolves". The one
 * place that sits inside that gap is the transaction's `complete` **event
 * listener**, dispatched before Dexie's own `oncomplete` resolves the
 * transaction promise — because this middleware registers its listener when the
 * DBCore transaction is created, strictly before Dexie assigns `oncomplete`.
 * So the durable write runs there, synchronously (a SQLite `COMMIT`),
 * and a transaction that resolved to the caller is always already on disk.
 *
 * Each request reserves a position when issued. Its continuation fills that
 * position with successful mutations (including generated keys) before the
 * transaction's `complete` macrotask, regardless of promise resolution order.
 *
 * `deleteRange` (what `Table.clear()` compiles to) is expanded into explicit
 * key deletions by querying the range first: a range is not replayable against
 * a key/value store, and losing `clear()` would make replay diverge.
 */
import { encodeKey } from "./canonical"
import type { DurabilityMutation } from "./types"

/** Minimal DBCore shapes. Kept structural so tests need no Dexie instance. */
export interface CaptureMutateRequest {
  type: "add" | "put" | "delete" | "deleteRange"
  trans: object
  keys?: unknown[]
  values?: unknown[]
  range?: unknown
  wantResults?: boolean
  [key: string]: unknown
}

export interface CaptureMutateResponse {
  results?: unknown[]
  failures?: Record<number, unknown> | unknown[]
  [key: string]: unknown
}

export interface CaptureTableLike {
  name: string
  schema: { primaryKey: { extractKey?: (value: unknown) => unknown } }
  mutate(req: CaptureMutateRequest): Promise<CaptureMutateResponse>
  query(req: unknown): Promise<{ result: unknown[] }>
  [key: string]: unknown
}

export interface CaptureTransactionLike {
  addEventListener?(type: string, listener: () => void): void
}

export interface CaptureCoreLike {
  table(name: string): CaptureTableLike
  transaction(stores: string[], mode: string, options?: unknown): CaptureTransactionLike
  [key: string]: unknown
}

export interface CaptureDexieLike {
  use(middleware: {
    stack: "dbcore"
    name: string
    create(down: CaptureCoreLike): CaptureCoreLike
  }): unknown
}

export interface CaptureOptions {
  /** Dexie database name — the `DurabilityMutation.database` value. */
  database: string
  /** Tables deliberately not persisted (mirrors the snapshot exclusions). */
  excludeTables?: readonly string[]
  /**
   * Durably record one transaction. Runs on the `complete` listener and MUST
   * be synchronous; throwing here surfaces as an unhandled event-listener
   * error, which is the correct outcome — a brain that cannot persist must not
   * keep serving as if it could.
   */
  onCommit: (mutations: DurabilityMutation[]) => void
  /**
   * Called as each mutation is recorded, while its transaction still runs and
   * so ahead of `onCommit`: where work the commit will need can start early
   * (the binary prefetch). `trans` is the transaction it belongs to. Must not
   * throw; it is not called while suppressed.
   */
  onRecord?: (mutation: DurabilityMutation, trans: object) => void
  /** Release prefetch pins after commit, abort, or a failed request. */
  onSettled?: (trans: object) => void
  /**
   * Asked after each write request on `trans` succeeds. A gate means "keep
   * this transaction open until `released()`": the capture keeps issuing a
   * no-op read on it (what `Dexie.waitFor` does) so it cannot commit, and
   * resolves the write once released. The event loop stays free meanwhile;
   * work the commit would otherwise wait for synchronously finishes first.
   */
  drain?: (trans: object) => DrainGate | undefined
  /** Test hook: overrides {@link DRAIN_HOLD_LIMIT_MS}. */
  drainHoldLimitMs?: number
}

/** See {@link CaptureOptions.drain}. */
export interface DrainGate {
  released: () => boolean
  /** A value that changes whenever the held work advances; the hold limit restarts on each change. */
  progress?: () => number
  /** Wait briefly (a few ms) for the work to advance, between two no-op reads. */
  pause?: () => void
}

/** The raw transaction DBCore hands the middleware (an `IDBTransaction`). */
interface HoldableTransaction {
  objectStoreNames: ArrayLike<string>
  objectStore(name: string): {
    get(key: unknown): { onsuccess: unknown; onerror: unknown; error?: unknown }
  }
}

/**
 * Longest a transaction is held without its gate making progress; the commit
 * then waits (or fails) as before. While the work advances the hold goes on,
 * since releasing it would only move the same wait onto the event loop.
 */
const DRAIN_HOLD_LIMIT_MS = 60_000

export interface CaptureHandle {
  /**
   * Run `fn` with capture suspended.
   *
   * Restore replays persisted rows back into Dexie; recording that replay
   * would double every row and desynchronise the sequence.
   */
  suppress<T>(fn: () => Promise<T>): Promise<T>
  /** Whether capture is currently suspended (diagnostics/tests). */
  isSuppressed(): boolean
}

/**
 * Install the capture middleware. MUST be called before Dexie opens — `db.use`
 * only records the middleware, and the DBCore stack is generated at open time,
 * so a post-open `use()` is inert until a reopen.
 */
export function installTransactionCapture(
  db: CaptureDexieLike,
  opts: CaptureOptions
): CaptureHandle {
  const excluded = new Set(opts.excludeTables ?? [])
  const pending = new WeakMap<object, DurabilityMutation[][]>()
  /** Transactions whose outcome listeners are attached. */
  const armed = new WeakSet<object>()
  /** Transactions opened through DBCore as read-only: never recorded. */
  const readOnly = new WeakSet<object>()
  /** Transactions currently held open by a drain gate. */
  const holds = new WeakMap<object, Promise<void>>()
  let suppressed = 0

  /**
   * Listen for a writing transaction's outcome, once. Transactions Dexie opens
   * through DBCore are armed as they are created; the versionchange
   * transaction of a schema upgrade is created by Dexie itself, out of this
   * middleware's sight, so it is armed by the first write recorded on it. Its
   * `complete` then records what the upgrade wrote (a live schema change, such
   * as a plugin adding its tables, can run upgrade functions that write).
   */
  function arm(trans: CaptureTransactionLike): void {
    if (armed.has(trans) || readOnly.has(trans)) return
    armed.add(trans)
    trans.addEventListener?.("complete", () => flush(trans))
    const abandon = () => {
      pending.delete(trans)
      opts.onSettled?.(trans)
    }
    trans.addEventListener?.("abort", abandon)
    trans.addEventListener?.("error", abandon)
  }

  function reserve(trans: object): DurabilityMutation[] {
    arm(trans as CaptureTransactionLike)
    const slot: DurabilityMutation[] = []
    const list = pending.get(trans)
    if (list) list.push(slot)
    else pending.set(trans, [slot])
    return slot
  }

  function flush(trans: object): void {
    try {
      const mutations = pending.get(trans)?.flat()
      pending.delete(trans)
      if (!mutations || mutations.length === 0) return
      if (suppressed > 0) return
      opts.onCommit(mutations)
    } finally {
      opts.onSettled?.(trans)
    }
  }

  db.use({
    stack: "dbcore",
    name: "headless-durability-capture",
    create(down) {
      return {
        ...down,
        transaction(stores: string[], mode: string, options?: unknown) {
          const trans = down.transaction(stores, mode, options)
          if (mode === "readwrite" || mode === "versionchange") arm(trans)
          else readOnly.add(trans)
          return trans
        },
        table(name: string) {
          const table = down.table(name)
          if (excluded.has(name)) return table
          return wrapTable(table, name)
        },
      }
    },
  })

  function wrapTable(table: CaptureTableLike, name: string): CaptureTableLike {
    return {
      ...table,
      mutate(req: CaptureMutateRequest) {
        if (suppressed > 0) return table.mutate(req)
        if (req.type === "deleteRange" || req.type === "delete")
          return mutateDelete(table, name, req)
        return mutateWrite(table, name, req)
      },
    }
  }

  /**
   * Resolve with `response` once the drain gate (if any) is released, keeping
   * `trans` alive meanwhile with a chain of no-op reads. Each read's success
   * either issues the next or resolves, so the caller's continuation still
   * runs while the transaction is active.
   */
  function afterDrain<T>(trans: object, response: T): Promise<T> | T {
    // One hold per transaction: other writes on it wait for the same release
    // instead of each running its own chain of reads.
    const active = holds.get(trans)
    if (active) return active.then(() => response)
    const gate = suppressed > 0 ? undefined : opts.drain?.(trans)
    if (!gate) return response
    const tx = trans as HoldableTransaction
    const store = tx.objectStore(tx.objectStoreNames[0])
    const limit = opts.drainHoldLimitMs ?? DRAIN_HOLD_LIMIT_MS
    let deadline = Date.now() + limit
    let progress = gate.progress?.()
    const hold = new Promise<void>((resolve, reject) => {
      const spin = () => {
        const now = gate.progress?.()
        if (now !== progress) {
          progress = now
          deadline = Date.now() + limit
        }
        if (gate.released() || Date.now() > deadline) {
          holds.delete(trans)
          resolve()
          return
        }
        gate.pause?.()
        const request = store.get(-Infinity)
        request.onsuccess = spin
        request.onerror = () => {
          holds.delete(trans)
          reject(request.error)
        }
      }
      spin()
    })
    holds.set(trans, hold)
    return hold.then(() => response)
  }

  function mutateWrite(
    table: CaptureTableLike,
    name: string,
    req: CaptureMutateRequest
  ): Promise<CaptureMutateResponse> {
    // Snapshot at issue time, before the caller can mutate an object or
    // transfer a buffer. Prefetch and commit share this same snapshot.
    let values: unknown[]
    try {
      values = structuredClone(req.values ?? [])
    } catch (error) {
      return abortOnReject(req.trans, Promise.reject(error))
    }
    const extract = table.schema.primaryKey.extractKey
    const knownKeys: unknown[] = req.keys ?? (extract ? values.map((value) => extract(value)) : [])
    const complete = knownKeys.length === values.length && knownKeys.every((k) => k !== undefined)

    // `onRecord` sees each write as the request is issued, which is when
    // IndexedDB clones the value: the binary prefetch copies the same bytes,
    // even if the caller transfers or changes a buffer right after the call.
    // The write joins the commit only from the continuation (a microtask off
    // the last request's `success`, still ahead of `complete`), minus the
    // requests DBCore reports as failed. DBCore never rejects for a failed
    // request: it keeps the error from aborting the transaction and reports
    // it in `failures`, so a refused `add` the caller catches leaves the
    // transaction to commit without that row; recording it up front persisted
    // a row IndexedDB never kept. Generated keys are asked for, and filled in
    // from `results`.
    const writes: DurabilityMutation[] = values.map((value, index) => ({
      database: opts.database,
      table: name,
      key: complete ? encodeKey(knownKeys[index]) : "",
      value: value ?? null,
    }))
    const slot = reserve(req.trans)
    for (const write of writes) opts.onRecord?.(write, req.trans)
    return abortOnReject(
      req.trans,
      table.mutate(complete ? req : { ...req, wantResults: true })
    ).then((response) => {
      const results = response.results ?? []
      const failures = normaliseFailures(response.failures)
      for (let index = 0; index < values.length; index += 1) {
        const write = writes[index]
        if (failures.has(index)) continue
        if (!complete) {
          const key = results[index] ?? knownKeys[index]
          if (key === undefined) continue
          write.key = encodeKey(key)
        }
        slot.push(write)
      }
      return afterDrain(req.trans, response)
    })
  }

  function mutateDelete(
    table: CaptureTableLike,
    name: string,
    req: CaptureMutateRequest
  ): Promise<CaptureMutateResponse> {
    const slot = reserve(req.trans)
    // Queue the key scan and the delete back-to-back. Waiting for the scan
    // first would let an intervening put be deleted without being journaled.
    const range = req.type === "deleteRange"
    const keys = range
      ? table
          .query({
            trans: req.trans,
            values: false,
            limit: Infinity,
            query: { index: table.schema.primaryKey, range: req.range },
          })
          .then(
            (found) => (found.result ?? []).map(encodeKey),
            (error: unknown) => {
              // The queued delete cannot be replayed without its keys.
              ;(req.trans as { abort?: () => void }).abort?.()
              throw error
            }
          )
      : (req.keys ?? []).map(encodeKey)
    const deletion = abortOnReject(req.trans, table.mutate(req))
    return Promise.all([keys, deletion]).then(([encoded, response]) => {
      const failures = normaliseFailures(response.failures)
      encoded.forEach((key, index) => {
        if (failures.has(range ? 0 : index)) return
        const mutation = { database: opts.database, table: name, key, value: null }
        opts.onRecord?.(mutation, req.trans)
        slot.push(mutation)
      })
      return response
    })
  }

  return {
    async suppress(fn) {
      suppressed += 1
      try {
        return await fn()
      } finally {
        suppressed -= 1
      }
    },
    isSuppressed: () => suppressed > 0,
  }
}

/**
 * What IndexedDB throws while a request is being issued: a value that cannot
 * be cloned, or an invalid key. A bulk write that throws one partway has
 * already issued the requests before it.
 */
const ISSUE_ERRORS: ReadonlySet<string> = new Set(["DataCloneError", "DataError"])

/**
 * A mutate rejected by one of {@link ISSUE_ERRORS} may have issued part of its
 * requests; a caller that catches inside the transaction would commit those
 * while the store, which records from the success path, keeps none. Abort
 * the transaction then, so IndexedDB keeps none either. Any other rejection
 * (a lower middleware refusing before it issues anything, such as a locked
 * cipher) leaves the transaction alone: nothing was written on either side,
 * and the caller keeps its own error and the rest of its transaction.
 */
function abortOnReject<T>(trans: object, mutation: Promise<T>): Promise<T> {
  return mutation.then(undefined, (error: unknown) => {
    const name = (error as { name?: unknown } | null)?.name
    if (typeof name === "string" && ISSUE_ERRORS.has(name)) {
      try {
        ;(trans as { abort?: () => void }).abort?.()
      } catch {
        // Already finished or aborting: nothing more can commit.
      }
    }
    throw error
  })
}

function normaliseFailures(failures: CaptureMutateResponse["failures"]): Set<number> {
  const set = new Set<number>()
  if (!failures) return set
  for (const key of Object.keys(failures)) {
    const index = Number(key)
    if (Number.isInteger(index)) set.add(index)
  }
  return set
}
