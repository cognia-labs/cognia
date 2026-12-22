/**
 * Which account this runtime is currently serving.
 *
 * The brain/desktop operates exactly one account database at a time, so the
 * active Dexie database name IS the authoritative scope — there is no separate
 * "current account" to drift from it.
 *
 * Extracted out of `lib/connectors/principal/resolve.ts`, which owned the only
 * copy. Anything wanting an account-scoped persistence key (the dock's layout
 * store, for one) would otherwise have to import the whole connectors module
 * graph — Lark envelopes, principal registries, feature flags — to ask one
 * question about the local database name.
 */

import { ACCOUNT_DB_PREFIX, ENCRYPTED_ACCOUNT_DB_SUFFIX } from "@/lib/runtime/account-database-name"
import { getDb } from "@/lib/db/schema"

/** Account id assumed when the runtime predates multi-account databases. */
export const DEFAULT_LOCAL_ACCOUNT_ID = "local_acct_a"

/** The account id of the open account-scoped database, or `null` when none is mounted. */
export function getOpenAccountDatabaseId(): string | null {
  try {
    const name = getDb().name
    if (name.startsWith(ACCOUNT_DB_PREFIX)) {
      // The PHYSICAL name: `<id>`, `<id>-encrypted-v1`, or
      // `<id>-target-<target>-encrypted-v1`. The encryption suffix used to stay
      // on, so an encrypted account (every desktop one) answered
      // `<id>-encrypted-v1` and missed everything stored under its real id,
      // its sign-in session first.
      let scoped = name.slice(ACCOUNT_DB_PREFIX.length)
      if (scoped.endsWith(ENCRYPTED_ACCOUNT_DB_SUFFIX)) {
        scoped = scoped.slice(0, -ENCRYPTED_ACCOUNT_DB_SUFFIX.length)
      }
      const targetSeparator = scoped.indexOf("-target-")
      return targetSeparator === -1 ? scoped : scoped.slice(0, targetSeparator)
    }
  } catch {
    // `getDb()` throws outside the browser/brain runtime (SSR pre-render, the
    // static export's build pass). Resolution never runs there, but the
    // fallback stays total so a caller can never see an exception for this.
  }
  return null
}

export function getActiveAccountId(): string {
  return (
    getOpenAccountDatabaseId() ?? process.env.COGNIA_LOCAL_ACCOUNT_ID ?? DEFAULT_LOCAL_ACCOUNT_ID
  )
}

/**
 * Broadcast for active account / cloud identity / org scope changes. Owned by
 * the kernel `account` layer so kernel auth/profile transitions publish without
 * depending upward on `collab`, while `lib/collab/scope-events` subscribes to
 * and re-exports the same channel.
 *
 * It reaches every window of this origin. A second window has the same profile
 * open, reads the same stored binding, and has no refresh of its own that would
 * notice the change: it kept acting in the org the first one had left. The
 * message carries nothing. Each window re-reads what is stored.
 */
const ACCOUNT_SCOPE_CHANNEL = "cognia:account-scope"
const scopeListeners = new Set<() => void>()
let scopeChannel: BroadcastChannel | null = null

/** Opened on first use; `null` where there is no other window to reach. */
function openScopeChannel(): BroadcastChannel | null {
  if (scopeChannel) return scopeChannel
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null
  try {
    scopeChannel = new BroadcastChannel(ACCOUNT_SCOPE_CHANNEL)
    // A channel never hears its own posts, so this is always another window,
    // and it is not posted on: that would bounce between windows forever.
    scopeChannel.onmessage = () => notifyScopeListeners()
    // The headless Host has a `window` shim, and Node's channel would keep its
    // process alive. Browsers have no `unref`.
    ;(scopeChannel as { unref?: () => void }).unref?.()
  } catch {
    // An opaque origin refuses the constructor; this window still works alone.
    scopeChannel = null
  }
  return scopeChannel
}

export function notifyAccountScopeChanged(): void {
  notifyScopeListeners()
  try {
    openScopeChannel()?.postMessage(null)
  } catch {
    // The change itself is already stored and this window already follows it.
  }
}

function notifyScopeListeners(): void {
  for (const listener of [...scopeListeners]) {
    try {
      listener()
    } catch {
      // One broken subscriber must not keep the others on the old scope.
    }
  }
}

export function subscribeAccountScopeChanged(listener: () => void): () => void {
  scopeListeners.add(listener)
  openScopeChannel()
  return () => {
    scopeListeners.delete(listener)
  }
}

/**
 * The profile an operation was started for is no longer the open one: it was
 * locked, switched or reopened. A typed error so callers can tell "this result
 * belongs to a profile that is gone" from a storage or network failure.
 */
export class AccountScopeChangedError extends Error {
  readonly code = "account_scope_changed"
  constructor(message = "The local profile changed during authentication.") {
    super(message)
    this.name = "AccountScopeChangedError"
  }
}

/** Capture one open profile lifetime, including lock/reopen of the same account. */
export function captureAccountScope(localAccountId = getActiveAccountId()): () => void {
  const database = getDb()
  const assertCurrent = () => {
    // Check the captured handle first: a lock must not reopen the legacy DB.
    if (!database.isOpen() || getDb() !== database || getActiveAccountId() !== localAccountId) {
      throw new AccountScopeChangedError()
    }
  }
  assertCurrent()
  return assertCurrent
}
