/**
 * Shared zustand-persist storage factory.
 *
 * Every persisted store used to do `createJSONStorage(() => localStorage)`.
 * That relies on a bare `localStorage` reference THROWING outside the browser:
 * zustand wraps the getter in a try/catch and disables persistence when it
 * throws. Node >= 26 broke that assumption — it declares `localStorage` as a
 * real global that evaluates to `undefined` (with an ExperimentalWarning)
 * unless `--localstorage-file` is passed, so nothing throws, zustand keeps the
 * `undefined` storage, and the first `setState` dies with
 * `Cannot read properties of undefined (reading 'setItem')`.
 *
 * That hits every Node-side consumer of a persisted store — CLI, sidecar,
 * headless — not just tests. Resolve the storage explicitly instead of
 * leaning on a ReferenceError.
 */

import { createJSONStorage } from "zustand/middleware"
import type { PersistStorage, StateStorage, StorageValue } from "zustand/middleware"

import { loggers } from "@cognia/logging"

/** Inert storage: persistence is simply skipped when there is no Web Storage. */
const noopStorage: StateStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
}

/**
 * Resolve the browser's localStorage, or an inert stand-in when unavailable
 * (SSR, the static-export prerender, Node-side CLI/sidecar/headless runs, or a
 * browser that denies storage access).
 */
export function resolvePersistStorage(): StateStorage {
  if (typeof window === "undefined") return noopStorage
  try {
    return window.localStorage ?? noopStorage
  } catch {
    // Safari/Chrome throw on `window.localStorage` when cookies are blocked.
    return noopStorage
  }
}

export interface PersistLocalStorageOptions {
  /**
   * Skip serialization and `localStorage.setItem` when `value.version` and
   * every top-level property of `value.state` are `Object.is`-equal to the
   * last value persisted by this adapter. Ideal for stores that combine
   * high-frequency transient fields (e.g. token streaming) with a static
   * `partialize` slice.
   */
  skipShallowEqual?: boolean
}

function shallowEqualStorageValue<S>(a: StorageValue<S> | undefined, b: StorageValue<S>): boolean {
  if (!a) return false
  if (a.version !== b.version) return false
  if (Object.is(a.state, b.state)) return true
  if (
    typeof a.state !== "object" ||
    a.state === null ||
    typeof b.state !== "object" ||
    b.state === null ||
    Array.isArray(a.state) ||
    Array.isArray(b.state)
  ) {
    return false
  }
  const aRec = a.state as Record<string, unknown>
  const bRec = b.state as Record<string, unknown>
  const aKeys = Object.keys(aRec)
  const bKeys = Object.keys(bRec)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false
    if (!Object.is(aRec[key], bRec[key])) return false
  }
  return true
}

const livePersistCaches = new Set<{ invalidate: (name?: string) => void }>()
/** Storage keys whose `persist` writes are suppressed, with nesting depth. */
const suppressedPersistWrites = new Map<string, number>()

function persistWritesSuppressed(name: string): boolean {
  return suppressedPersistWrites.has(name)
}

/**
 * Run `fn` without writing Zustand `persist` snapshots for the storage key
 * `name` to `localStorage`. Every other key keeps persisting: a subscriber
 * that writes another persisted store while `fn` runs must not lose its write.
 *
 * Used by per-account storage lifecycles during `activate` (hydrating a
 * snapshot that was just read from disk) and `clear` (resetting in-memory
 * state after switching back to the unscoped base key so lock/sign-out never
 * clobbers guest/pre-sign-in storage).
 */
export function withoutPersistWrites<T>(name: string, fn: () => T): T {
  suppressedPersistWrites.set(name, (suppressedPersistWrites.get(name) ?? 0) + 1)
  try {
    return fn()
  } finally {
    const depth = (suppressedPersistWrites.get(name) ?? 1) - 1
    if (depth > 0) suppressedPersistWrites.set(name, depth)
    else suppressedPersistWrites.delete(name)
  }
}

/** Keys whose latest state did not reach storage, with what refused it. */
const failedPersistWrites = new Map<string, unknown>()

/**
 * Why the latest state {@link persistLocalStorage} saved under `name` is not in
 * storage, or `null` when it is there.
 *
 * `set()` never throws on a full or blocked storage, so a store keeps working
 * from memory. A caller about to do something that cannot be undone on the
 * strength of a saved change asks here first: after a restart, only what was
 * stored is left.
 */
export function persistWriteFailure(name: string): Error | null {
  if (!failedPersistWrites.has(name)) return null
  const cause = failedPersistWrites.get(name)
  return cause instanceof Error ? cause : new Error(String(cause))
}

/**
 * Safely read a raw string from `localStorage`, returning `null` when storage
 * is unavailable or throws (SSR, Node, blocked cookies).
 */
export function safeLocalStorageGetItem(key: string): string | null {
  try {
    const value = resolvePersistStorage().getItem(key)
    return typeof value === "string" ? value : null
  } catch (error) {
    loggers.store.warn("Persist read failed", {
      name: key,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Safely remove a key from `localStorage`, catching security/unavailable errors.
 */
export function safeLocalStorageRemoveItem(key: string): void {
  try {
    resolvePersistStorage().removeItem(key)
  } catch (error) {
    loggers.store.warn("Persist remove failed", {
      name: key,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Drop pending coalesced timers and `skipShallowEqual` caches (for one key or
 * all keys). Call before writing or clearing `window.localStorage` externally
 * (e.g. backup restore / rollback) so a queued timer cannot clobber the new
 * snapshot and future writes are not falsely deduplicated.
 */
export function invalidatePendingPersistWrites(name?: string): void {
  for (const cache of livePersistCaches) cache.invalidate(name)
}

/**
 * Drop-in replacement for `createJSONStorage(() => localStorage)` in a
 * `persist(...)` config. Behaves identically in the browser while catching
 * storage quota/security write failures so `set()` never throws synchronously.
 */
export function persistLocalStorage<S = unknown>(
  options: PersistLocalStorageOptions = {}
): PersistStorage<S> | undefined {
  const inner = createJSONStorage<S>(resolvePersistStorage)
  if (!inner) return undefined
  const lastWritten = options.skipShallowEqual ? new Map<string, StorageValue<S>>() : null
  if (lastWritten) {
    livePersistCaches.add({
      invalidate: (name?: string) => {
        if (name === undefined) lastWritten.clear()
        else lastWritten.delete(name)
      },
    })
  }
  return {
    getItem: (name) => {
      const value = inner.getItem(name)
      if (lastWritten) {
        if (value == null) lastWritten.delete(name)
        else lastWritten.set(name, value as StorageValue<S>)
      }
      return value
    },
    setItem: (name, value) => {
      if (persistWritesSuppressed(name)) return
      if (lastWritten && shallowEqualStorageValue(lastWritten.get(name), value)) {
        // Back to what storage holds: the change it refused is gone.
        failedPersistWrites.delete(name)
        return
      }
      try {
        inner.setItem(name, value)
        lastWritten?.set(name, value)
        failedPersistWrites.delete(name)
      } catch (error) {
        failedPersistWrites.set(name, error)
        loggers.store.warn("Persist write failed", {
          name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
    removeItem: (name) => {
      lastWritten?.delete(name)
      failedPersistWrites.delete(name)
      try {
        inner.removeItem(name)
      } catch (error) {
        loggers.store.warn("Persist remove failed", {
          name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
  }
}

// =============================================================================
// Saved state across versions
// =============================================================================

/**
 * The `migrate` option of a store whose saved state survives a new `version`.
 *
 * Without one, zustand drops everything a store saved as soon as its version
 * number differs, in either direction. Here the saved state goes to `merge`
 * unconverted, so `merge` has to check it field by field (`restoreFields`).
 *
 * `startOverBefore` names the first version whose fields mean what they mean
 * now. A state saved before it would be misread, so it is not read at all; the
 * store says why next to the number.
 */
export function keepSavedState<P>({ startOverBefore = 0 } = {}): (
  saved: unknown,
  version: number
) => P {
  // Not checked yet; `merge` treats it as unknown.
  return (saved, version) => (version < startOverBefore ? undefined : saved) as P
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** `saved` where it has the shape of `fallback`, else `fallback`; nested fields one by one. */
function restoreValue(fallback: unknown, saved: unknown): unknown {
  // Nothing to compare with: a nullable field needs its own check.
  if (fallback === null || fallback === undefined) return saved
  if (Array.isArray(fallback)) return Array.isArray(saved) ? saved : fallback
  if (!isPlainRecord(fallback)) return typeof saved === typeof fallback ? saved : fallback
  if (!isPlainRecord(saved)) return fallback
  const restored = { ...saved }
  for (const [key, value] of Object.entries(fallback))
    restored[key] = key in saved ? restoreValue(value, saved[key]) : value
  return restored
}

/**
 * The `merge` option that restores the fields of `defaults` from a saved state.
 * A field that was not saved gets its default, and so does one of another type.
 * `checks` go further where the type says too little, such as a choice between
 * fixed values or a nullable field. Fields that are not in `defaults` are no
 * longer known and are left out.
 */
export function restoreFields<P extends object>(
  defaults: P,
  checks: { [K in keyof P]?: (saved: P[K]) => P[K] } = {}
) {
  return <S extends P>(saved: unknown, current: S): S => {
    if (!isPlainRecord(saved)) return current
    const restored: Partial<P> = {}
    for (const key of Object.keys(defaults) as (keyof P & string)[]) {
      const value = (
        key in saved ? restoreValue(defaults[key], saved[key]) : defaults[key]
      ) as P[typeof key]
      const check = checks[key]
      restored[key] = check ? check(value) : value
    }
    return { ...current, ...restored }
  }
}

/** A check for {@link restoreFields}: one of `values`, else `fallback`. */
export function oneOf<T>(values: readonly T[], fallback: T): (saved: T) => T {
  return (saved) => (values.includes(saved) ? saved : fallback)
}

// =============================================================================
// Coalesced writes
// =============================================================================

/** Default quiet period before a coalesced write lands. */
export const PERSIST_COALESCE_WAIT_MS = 250
/** Default ceiling: a write never waits longer than this behind a busy store. */
export const PERSIST_COALESCE_MAX_WAIT_MS = 1000

export interface CoalescedPersistOptions extends PersistLocalStorageOptions {
  /** Quiet period after the last change before the write lands. */
  waitMs?: number
  /** Longest a pending write may be held while changes keep arriving. */
  maxWaitMs?: number
}

/**
 * A persist storage whose writes are coalesced. `flush` writes what is pending
 * now (for one key or all of them); `cancel` drops a pending write without
 * writing it, for a key that is about to be deleted.
 */
export interface CoalescedPersistStorage<S> extends PersistStorage<S> {
  flush: (name?: string) => void
  cancel: (name: string) => void
  /** Whether a write for `name` (or any key) is still pending. */
  hasPending: (name?: string) => boolean
}

interface PendingWrite<S> {
  value: StorageValue<S>
  firstAt: number
  timer: ReturnType<typeof setTimeout>
}

const liveCoalescedStorages = new Set<{ flush: () => void }>()
let lifecycleInstalled = false

/**
 * Write every coalesced persist store's pending state now. Runs on its own when
 * the page is hidden or unloaded; call it before reading a coalesced key
 * straight out of localStorage.
 */
export function flushPendingPersistWrites(): void {
  for (const storage of liveCoalescedStorages) storage.flush()
}

function installLifecycleFlush(): void {
  if (
    lifecycleInstalled ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  )
    return
  lifecycleInstalled = true
  // `pagehide` and a hidden document are the last moments a page (or a Tauri
  // webview being closed) reliably runs script; `beforeunload` covers the
  // engines that skip one of them.
  window.addEventListener("pagehide", flushPendingPersistWrites)
  window.addEventListener("beforeunload", flushPendingPersistWrites)
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushPendingPersistWrites()
    })
  }
}

/**
 * `persistLocalStorage()` with coalesced writes, for a store that changes in
 * bursts and persists a large snapshot.
 *
 * zustand's `persist` serializes and writes the whole partialized state on
 * EVERY `set()`. For a store that mutates dozens of times a second (the plugin
 * store while plugins activate) that is a synchronous `JSON.stringify` and a
 * synchronous localStorage write per change, on the main thread. Here the
 * latest value is held and written once the store has been quiet for `waitMs`
 * (or after `maxWaitMs` at most), so a burst costs one write. Serialization is
 * deferred too: the held value is the state object, not a string.
 *
 * Reads see pending values, so a rehydrate inside the window gets the latest
 * state. Pending writes are flushed when the page is hidden or unloaded.
 * Without a browser (SSR, CLI, sidecar) writes pass straight through to the
 * inert storage, so no timer is ever left running there.
 */
export function persistCoalescedLocalStorage<S>(
  options: CoalescedPersistOptions = {}
): CoalescedPersistStorage<S> {
  const waitMs = options.waitMs ?? PERSIST_COALESCE_WAIT_MS
  const maxWaitMs = Math.max(waitMs, options.maxWaitMs ?? PERSIST_COALESCE_MAX_WAIT_MS)
  // `resolvePersistStorage` never throws, so `createJSONStorage` always
  // returns a storage; the fallback only satisfies its `| undefined` type.
  const inner = createJSONStorage<S>(resolvePersistStorage) ?? {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }
  const pending = new Map<string, PendingWrite<S>>()
  const failedRetry = new Map<string, StorageValue<S>>()
  const lastWritten = options.skipShallowEqual ? new Map<string, StorageValue<S>>() : null

  const writeNow = (name: string, value: StorageValue<S>) => {
    try {
      inner.setItem(name, value)
      failedRetry.delete(name)
      lastWritten?.set(name, value)
    } catch (error) {
      // Keep the latest failed snapshot in memory so rehydrate sees it and the
      // next flush/lifecycle event retries rather than silently dropping state.
      failedRetry.set(name, value)
      // A timer has no caller to throw to; a full or denied storage must not
      // become an uncaught error. The next change retries the write.
      loggers.store.warn("Coalesced persist write failed", {
        name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const flush = (name?: string) => {
    const names =
      name === undefined ? [...new Set([...pending.keys(), ...failedRetry.keys()])] : [name]
    for (const key of names) {
      const entry = pending.get(key)
      if (entry) {
        clearTimeout(entry.timer)
        pending.delete(key)
        writeNow(key, entry.value)
        continue
      }
      const failed = failedRetry.get(key)
      if (failed) writeNow(key, failed)
    }
  }

  const cancel = (name: string) => {
    const entry = pending.get(name)
    if (entry) {
      clearTimeout(entry.timer)
      pending.delete(name)
    }
    failedRetry.delete(name)
    lastWritten?.delete(name)
  }

  const invalidate = (name?: string) => {
    if (name !== undefined) {
      cancel(name)
      return
    }
    for (const entry of pending.values()) clearTimeout(entry.timer)
    pending.clear()
    failedRetry.clear()
    lastWritten?.clear()
  }

  const storage: CoalescedPersistStorage<S> = {
    getItem: (name) => {
      const buffered = pending.get(name)?.value ?? failedRetry.get(name)
      if (buffered !== undefined) return buffered
      const value = inner.getItem(name)
      if (lastWritten) {
        if (value == null) lastWritten.delete(name)
        else lastWritten.set(name, value as StorageValue<S>)
      }
      return value
    },
    setItem: (name, value) => {
      if (persistWritesSuppressed(name)) return
      const previous = pending.get(name)
      if (lastWritten) {
        if (!failedRetry.has(name) && shallowEqualStorageValue(lastWritten.get(name), value)) {
          if (previous) {
            clearTimeout(previous.timer)
            pending.delete(name)
          }
          return
        }
        if (previous && shallowEqualStorageValue(previous.value, value)) {
          return
        }
      }
      if (typeof window === "undefined") {
        writeNow(name, value)
        return
      }
      installLifecycleFlush()
      const now = Date.now()
      if (previous) clearTimeout(previous.timer)
      const firstAt = previous?.firstAt ?? now
      const delay = Math.max(0, Math.min(waitMs, firstAt + maxWaitMs - now))
      pending.set(name, { value, firstAt, timer: setTimeout(() => flush(name), delay) })
    },
    removeItem: (name) => {
      cancel(name)
      try {
        inner.removeItem(name)
      } catch (error) {
        loggers.store.warn("Coalesced persist remove failed", {
          name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
    flush,
    cancel,
    hasPending: (name) => (name === undefined ? pending.size > 0 : pending.has(name)),
  }
  liveCoalescedStorages.add({ flush: () => flush() })
  livePersistCaches.add({ invalidate })
  return storage
}

// =============================================================================
// Account-scoped persist bucket lifecycle
// =============================================================================

/**
 * Read and parse the persisted `state` payload from a Zustand persist JSON
 * envelope in `localStorage`. Returns `undefined` when unavailable, malformed,
 * or mismatched against `expectedVersion`.
 */
export function readPersistedStorageState<T = unknown>(
  storageKey: string,
  expectedVersion?: number
): T | undefined {
  const raw = safeLocalStorageGetItem(storageKey)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as { state?: unknown; version?: unknown } | null
    if (!parsed || typeof parsed !== "object") return undefined
    if (expectedVersion !== undefined && parsed.version !== expectedVersion) return undefined
    return parsed.state as T | undefined
  } catch {
    return undefined
  }
}

export interface AccountScopedPersistLifecycleOptions<S> {
  /** Unscoped signed-out storage key. */
  baseKey: string
  /** Build the per-account storage key for `accountId`. */
  keyForAccount: (accountId: string) => string
  /** Zustand persisted store whose storage bucket is switched. */
  store: {
    setState: (partial: S | Partial<S>) => void
    persist: {
      getOptions: () => { name?: string }
      setOptions: (options: { name: string }) => void
    }
  }
  /** Optional coalesced storage so outgoing writes flush and incoming stale timers cancel. */
  storage?: Pick<CoalescedPersistStorage<unknown>, "flush" | "cancel">
  /** Read and normalize the persisted slice for `storageKey` into an activation patch. */
  readState: (storageKey: string) => Partial<S>
  /** Produce the signed-out reset patch (fresh mutable collections if needed). */
  resetState: () => Partial<S>
  /** Optional side effect run right before switching the active storage bucket. */
  onBeforeSwitch?: (targetKey: string) => void
  /** Optional cleanup hook run after removing an account's persisted storage key. */
  onPurge?: (accountId: string) => void
  /**
   * When `true`, `activate()` allows the hydrated snapshot to write back to the
   * newly selected account key (preserving stores whose schema normalization
   * primes the bucket on activation). `clear()` always suppresses writes.
   */
  persistOnActivate?: boolean
}

export interface AccountScopedPersistLifecycle {
  activate: (accountId: string) => void
  clear: () => void
  purge: (accountId: string) => void
}

/**
 * Create uniform `activate` / `clear` / `purge` lifecycle handlers for a
 * persisted Zustand store whose `localStorage` bucket is partitioned per
 * `LocalAccount`.
 *
 * Guarantees:
 * - Any pending coalesced write for the outgoing key flushes under its own name
 *   before the store is repointed, including when the incoming key is the same
 *   one (a `clear` while already signed out keeps the edits made there).
 * - Any stale pending write or shallow-equal cache entry for a different
 *   incoming key is discarded before hydration.
 * - Both `activate` and `clear` hydrate inside `withoutPersistWrites` for the
 *   incoming key only, so switching accounts neither overwrites restored
 *   preferences nor clobbers the unscoped signed-out bucket, while other
 *   stores written by subscribers during the switch still persist.
 * - `purge` cancels pending writes before deleting the key so delayed flushes
 *   cannot resurrect deleted account data.
 */
export function createAccountScopedPersistLifecycle<S>(
  options: AccountScopedPersistLifecycleOptions<S>
): AccountScopedPersistLifecycle {
  const {
    baseKey,
    keyForAccount,
    store,
    storage,
    readState,
    resetState,
    onBeforeSwitch,
    onPurge,
    persistOnActivate = false,
  } = options

  const switchTo = (
    targetKey: string,
    nextState: () => Partial<S>,
    suppressWrites: boolean
  ): void => {
    const currentKey = store.persist.getOptions().name
    // The outgoing bucket keeps its latest snapshot on disk, whatever comes next.
    if (storage && currentKey) storage.flush(currentKey)
    if (currentKey !== targetKey) {
      storage?.cancel(targetKey)
      invalidatePendingPersistWrites(targetKey)
    }
    onBeforeSwitch?.(targetKey)
    store.persist.setOptions({ name: targetKey })
    if (suppressWrites) {
      withoutPersistWrites(targetKey, () => {
        store.setState(nextState())
      })
    } else {
      store.setState(nextState())
    }
  }

  return {
    activate: (accountId: string) => {
      const targetKey = keyForAccount(accountId)
      switchTo(targetKey, () => readState(targetKey), !persistOnActivate)
    },
    clear: () => {
      switchTo(baseKey, resetState, true)
    },
    purge: (accountId: string) => {
      const targetKey = keyForAccount(accountId)
      storage?.cancel(targetKey)
      invalidatePendingPersistWrites(targetKey)
      safeLocalStorageRemoveItem(targetKey)
      onPurge?.(accountId)
    },
  }
}
