"use client"

/**
 * Generic, namespace-parameterized secret store backed by the OS keyring
 * (Tauri) or Capacitor SecureStorage (mobile), with an in-memory fallback
 * for web/dev. Stores opaque strings — callers serialize their own shape.
 *
 * This is the generalized form of the credential store in
 * `turn-credentials.ts` (which predates it and keeps its own, well-tested
 * copy for the static-TURN path). New secret kinds — e.g. the ephemeral
 * TURN provider API token (ADR-0021) — use this under their own namespace
 * so secrets never land in Dexie.
 *
 * Backends, in order of preference:
 *   - **Tauri desktop** — `secret_store_*` commands → encrypted store whose master key uses the OS keyring.
 *   - **Capacitor mobile** — `SecureStoragePlugin` → iOS Keychain /
 *     Android Keystore.
 *   - **Headless Node backend** — service-scoped companion RPC → encrypted server store.
 *   - **Web / SSR / dev** — in-memory fallback (per-instance).
 */

import { isCapacitor, isTauri, transport } from "@/lib/tauri"
import { isHeadlessHost } from "@/lib/platform/detect"
import { makeDefaultLoader } from "@/lib/capacitor/_shared"
import {
  isMissingSecureStorageItem,
  ignoreMissingSecureStorageItem,
} from "@/lib/capacitor/secure-storage"
import { getActiveBrowserVault } from "@/lib/runtime/browser-vault"

export interface KeyringStore {
  save(keyId: string, value: string): Promise<void>
  load(keyId: string): Promise<string | null>
  delete(keyId: string): Promise<void>
  /** Whether values currently survive a process/browser restart. */
  isPersistent?(): boolean
}

// ---------------------------------------------------------------------------
// Backend: Tauri (OS keyring)
// ---------------------------------------------------------------------------

type KeyringCall = (name: string, params: Record<string, unknown>) => Promise<unknown>

class TauriSecretStore implements KeyringStore {
  constructor(
    private readonly namespace: string,
    private readonly call: KeyringCall
  ) {}
  async save(keyId: string, value: string): Promise<void> {
    await this.call("secret_store_set", {
      input: { namespace: this.namespace, key: keyId, value },
    })
  }
  async load(keyId: string): Promise<string | null> {
    const raw = await this.call("secret_store_get", {
      input: { namespace: this.namespace, key: keyId },
    })
    return typeof raw === "string" ? raw : null
  }
  async delete(keyId: string): Promise<void> {
    await this.call("secret_store_delete", {
      input: { namespace: this.namespace, key: keyId },
    })
  }
  isPersistent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Backend: Capacitor (SecureStoragePlugin)
// ---------------------------------------------------------------------------

interface SecureStoragePluginShape {
  set(opts: { key: string; value: string }): Promise<unknown>
  get(opts: { key: string }): Promise<{ value: string }>
  remove(opts: { key: string }): Promise<unknown>
}

/** Resolve the SecureStorage plugin via the canonical loader. The
 *  package-name literal MUST stay in lockstep with `mobile/package.json`
 *  (see the `turn-credentials.ts` regression test). Initialization errors stay
 *  observable and are retried on the next operation. */
async function loadSecureStorage(): Promise<SecureStoragePluginShape> {
  return makeDefaultLoader<SecureStoragePluginShape>(
    "capacitor-secure-storage-plugin",
    "SecureStoragePlugin"
  )()
}

class CapacitorSecureStore implements KeyringStore {
  constructor(private readonly namespace: string) {}
  private cache: Promise<SecureStoragePluginShape> | null = null
  private get plugin(): Promise<SecureStoragePluginShape> {
    if (!this.cache) {
      this.cache = loadSecureStorage().catch((error) => {
        this.cache = null
        throw error
      })
    }
    return this.cache
  }
  private prefixed(keyId: string): string {
    return `${this.namespace}.${keyId}`
  }
  async save(keyId: string, value: string): Promise<void> {
    const plugin = await this.plugin
    await plugin.set({ key: this.prefixed(keyId), value })
  }
  async load(keyId: string): Promise<string | null> {
    const plugin = await this.plugin
    try {
      const got = await plugin.get({ key: this.prefixed(keyId) })
      return typeof got.value === "string" ? got.value : null
    } catch (error) {
      if (isMissingSecureStorageItem(error)) return null
      throw error
    }
  }
  async delete(keyId: string): Promise<void> {
    const plugin = await this.plugin
    try {
      await plugin.remove({ key: this.prefixed(keyId) })
    } catch (error) {
      ignoreMissingSecureStorageItem(error)
    }
  }
  isPersistent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Backend: web / dev fallback (in-memory)
// ---------------------------------------------------------------------------

type SessionFallbackEntry = { op: "set"; value: string } | { op: "delete" }

/**
 * Shared in-process fallback entries for Web mode while the active account's
 * Browser Vault is locked, partitioned by `(namespace, localAccountId)` so:
 *   1. Independent instances of the same namespace within one account session
 *      see each other's writes instead of failing readback.
 *   2. Values written while locked are bound to the active account and can
 *      never be read by or promoted into another account's Vault.
 *   3. Locked-state updates and deletions override stale Vault entries when
 *      the same account unlocks its Vault (F1 sibling).
 */
const sharedSessionFallbacks = new Map<string, Map<string, SessionFallbackEntry>>()
let sessionFallbackWarned = false
let lastObservedAccountId: string | null = null

function warnSessionFallbackOnce(): void {
  if (sessionFallbackWarned) return
  sessionFallbackWarned = true
  console.warn(
    "[keyring-store] No OS keyring available — secrets are kept in process memory only. " +
      "This path is intended for local development; deploy to Tauri or Capacitor for real persistence."
  )
}

function purgeOtherAccountFallbacks(activeAccountId: string): void {
  for (const bucketKey of [...sharedSessionFallbacks.keys()]) {
    const separator = bucketKey.lastIndexOf("\0")
    const owner = separator === -1 ? "" : bucketKey.slice(separator + 1)
    if (owner !== activeAccountId) sharedSessionFallbacks.delete(bucketKey)
  }
}

interface ActiveAccountModule {
  getActiveAccountId: () => string
  subscribeAccountScopeChanged: (listener: () => void) => () => void
}

let activeAccountMod: ActiveAccountModule | null = null
let activeAccountModPromise: Promise<ActiveAccountModule | null> | null = null
let unsubscribeAccountScope: (() => void) | null = null

function loadActiveAccountModule(): Promise<ActiveAccountModule | null> {
  if (activeAccountMod) return Promise.resolve(activeAccountMod)
  activeAccountModPromise ??= import("@/lib/accounts/active-account-id")
    .then((mod) => {
      activeAccountMod = mod
      if (!unsubscribeAccountScope) {
        unsubscribeAccountScope = mod.subscribeAccountScopeChanged(() => {
          const current = mod.getActiveAccountId()
          if (lastObservedAccountId !== null && lastObservedAccountId !== current) {
            purgeOtherAccountFallbacks(current)
          }
          lastObservedAccountId = current
        })
      }
      return mod
    })
    .catch(() => null)
  return activeAccountModPromise
}

async function currentAccountId(): Promise<string> {
  const mod = await loadActiveAccountModule()
  const id = mod?.getActiveAccountId() ?? process.env.COGNIA_LOCAL_ACCOUNT_ID ?? "local_acct_a"
  lastObservedAccountId = id
  return id
}

function fallbackBucket(
  namespace: string,
  localAccountId: string,
  create: boolean
): Map<string, SessionFallbackEntry> | undefined {
  const bucketKey = `${namespace}\0${localAccountId}`
  let bucket = sharedSessionFallbacks.get(bucketKey)
  if (!bucket && create) {
    bucket = new Map()
    sharedSessionFallbacks.set(bucketKey, bucket)
  }
  return bucket
}

function resolveMatchingBrowserVault(localAccountId: string) {
  const vault = getActiveBrowserVault()
  if (!vault) return null
  if (vault.localAccountId && vault.localAccountId !== localAccountId) return null
  return vault
}

/**
 * Web adapter that upgrades transparently from account-bound session memory to
 * the encrypted account Browser Vault as soon as that same account's vault is
 * unlocked. The namespace remains part of the stored name so independent domain
 * modules cannot collide.
 */
class BrowserVaultStore implements KeyringStore {
  constructor(private readonly namespace: string) {
    // Warm the dynamic active-account-id loader without adding a static import
    // cycle (`schema.ts` -> `capture-middleware` -> `keyring-store.ts`).
    void loadActiveAccountModule()
  }

  private name(keyId: string): string {
    return `keyring:${this.namespace}:${keyId}`
  }

  async save(keyId: string, value: string): Promise<void> {
    const localAccountId = await currentAccountId()
    const vault = resolveMatchingBrowserVault(localAccountId)
    if (vault) {
      await vault.storeSecret(this.name(keyId), value)
      fallbackBucket(this.namespace, localAccountId, false)?.delete(keyId)
      return
    }
    warnSessionFallbackOnce()
    fallbackBucket(this.namespace, localAccountId, true)!.set(keyId, { op: "set", value })
  }

  async load(keyId: string): Promise<string | null> {
    const localAccountId = await currentAccountId()
    const bucket = fallbackBucket(this.namespace, localAccountId, false)
    const pending = bucket?.get(keyId)
    const vault = resolveMatchingBrowserVault(localAccountId)
    if (vault) {
      if (pending) {
        if (pending.op === "delete") {
          await vault.deleteSecret(this.name(keyId))
          bucket!.delete(keyId)
          return null
        }
        // A value written while this account's vault was locked supersedes any
        // older vault entry. Promote before returning so the next session can
        // recover it; clear the session entry only after the durable write.
        await vault.storeSecret(this.name(keyId), pending.value)
        bucket!.delete(keyId)
        return pending.value
      }
      return vault.loadSecret(this.name(keyId))
    }
    if (!pending || pending.op === "delete") return null
    return pending.value
  }

  async delete(keyId: string): Promise<void> {
    const localAccountId = await currentAccountId()
    const vault = resolveMatchingBrowserVault(localAccountId)
    if (vault) {
      await vault.deleteSecret(this.name(keyId))
      fallbackBucket(this.namespace, localAccountId, false)?.delete(keyId)
      return
    }
    // Record a session-level tombstone for this account so unlocking its vault
    // later purges any older persisted copy rather than resurrecting it.
    fallbackBucket(this.namespace, localAccountId, true)!.set(keyId, { op: "delete" })
  }

  isPersistent(): boolean {
    const vault = getActiveBrowserVault()
    if (!vault) return false
    const knownAccountId =
      activeAccountMod?.getActiveAccountId() ??
      process.env.COGNIA_LOCAL_ACCOUNT_ID ??
      lastObservedAccountId
    if (knownAccountId) {
      return resolveMatchingBrowserVault(knownAccountId) !== null
    }
    // Cold-start before the dynamic active-account-id loader settles: an
    // unlocked Browser Vault is mounted in this tab, so report persistent
    // rather than falsely comparing against a hardcoded default account id.
    void loadActiveAccountModule()
    return true
  }
}

/** Test hook: clear in-memory web session fallback entries across namespaces. */
export function __resetKeyringStoreForTesting(): void {
  sharedSessionFallbacks.clear()
  sessionFallbackWarned = false
  lastObservedAccountId = null
  unsubscribeAccountScope?.()
  unsubscribeAccountScope = null
  activeAccountMod = null
  activeAccountModPromise = null
}

/**
 * The Keychain / Keystore store on its own, for `lib/keyring`, which picks its
 * backend per platform itself and only needs this one.
 */
export function createCapacitorSecureStore(namespace: string): KeyringStore {
  return new CapacitorSecureStore(namespace)
}

/**
 * Build a keyring store for the given namespace. The namespace surfaces in
 * OS keyring UIs (e.g. `com.cognia.<namespace>/v1`) and prefixes the
 * Capacitor SecureStorage key, so distinct callers never collide.
 */
export function createKeyringStore(namespace: string): KeyringStore {
  if (isTauri() || isHeadlessHost()) {
    return new TauriSecretStore(namespace, (name, params) => transport.call(name, params))
  }
  // A number of domain tests intentionally provide a minimal `@/lib/tauri`
  // mock with only `isTauri`. Keep the Web path resilient to that supported
  // test/runtime seam instead of requiring every consumer to mock Capacitor.
  if (typeof isCapacitor === "function" && isCapacitor()) {
    return new CapacitorSecureStore(namespace)
  }
  return new BrowserVaultStore(namespace)
}

/**
 * Build a keyring store that is pinned to the current desktop process.
 *
 * Unlike {@link createKeyringStore}, this bypasses Cognia's process-wide
 * local/remote routing transport. Use it when a credential must stay on the
 * explicitly selected local execution host (for example a Sites provider
 * token). It deliberately fails outside Tauri instead of falling back to an
 * ambiguous remote or in-memory location.
 */
export function createLocalKeyringStore(namespace: string): KeyringStore {
  if (!isTauri()) throw new Error("local Tauri keyring is unavailable")
  return new TauriSecretStore(namespace, async (name, params) => {
    const { invoke } = await import("@tauri-apps/api/core")
    return invoke(name, params)
  })
}
