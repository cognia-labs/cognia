// In-memory cache for the subscription-vault sync passphrase, plus the
// opt-in keyring persistence layer. Mirrors `lib/webdav/passphrase-cache.ts`
// (same threat model, same `webdavSync.rememberPassphrase` opt-in toggle, both
// copies belong to one account database) but holds a SEPARATE secret under a
// separate keyring key — the data-backup passphrase and the subscription
// passphrase are independent.
//
// Module-level singleton: tests must call `clearSubscriptionSyncPassphrase()`
// in afterEach.

import {
  captureDatabaseScope,
  onActiveDatabaseChange,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { clearSecret, getSecret, setSecret } from "@/lib/keyring"
import { syncSecretRef } from "@/lib/keyring/sync-secrets"

let cached: string | null = null

// Another account, or this one after a lock, starts without it.
onActiveDatabaseChange(() => {
  cached = null
})

/**
 * `scope` is the database the passphrase was proven for. An operation that
 * outlived it must not unlock the account that is active by now.
 */
export function setSubscriptionSyncPassphrase(
  passphrase: string | null,
  scope: DatabaseScopeSnapshot = captureDatabaseScope()
): void {
  if (!scope.isActive()) return
  cached = passphrase && passphrase.length > 0 ? passphrase : null
}

export function getSubscriptionSyncPassphrase(): string | null {
  return cached
}

export function hasSubscriptionSyncPassphrase(): boolean {
  return cached !== null
}

export function clearSubscriptionSyncPassphrase(): void {
  cached = null
}

/**
 * Persist a proven passphrase to the keyring — but ONLY when the user opted
 * into `webdavSync.rememberPassphrase`. Called after a successful
 * encrypt/decrypt proved the passphrase correct. Best-effort: a keyring
 * failure never fails the parent operation.
 */
export async function persistSubscriptionSyncPassphrase(
  passphrase: string,
  scope: DatabaseScopeSnapshot = captureDatabaseScope()
): Promise<void> {
  if (!passphrase || !scope.isActive()) return
  try {
    const settings = await getSettings()
    if (!scope.isActive() || settings.webdavSync?.rememberPassphrase !== true) return
    await setSecret(syncSecretRef("subscription-passphrase", scope.databaseName), passphrase)
  } catch {
    // Keyring unavailable — the session cache still works.
  }
}

/**
 * Boot hydration: when the user opted in and a passphrase is stored, load it
 * into the session cache so unattended uploads can run. Returns true when
 * the cache holds a passphrase afterwards. Never throws.
 */
export async function loadPersistedSubscriptionSyncPassphrase(): Promise<boolean> {
  if (cached !== null) return true
  const scope = captureDatabaseScope()
  try {
    const settings = await getSettings()
    if (!scope.isActive() || settings.webdavSync?.rememberPassphrase !== true) return false
    const stored = await getSecret(syncSecretRef("subscription-passphrase", scope.databaseName))
    if (!stored || !scope.isActive()) return false
    cached = stored
    return true
  } catch {
    return false
  }
}

/** Remove the keyring copy. The session cache stays valid until the app exits. */
export async function clearStoredSubscriptionSyncPassphrase(): Promise<void> {
  await clearSecret(syncSecretRef("subscription-passphrase", captureDatabaseScope().databaseName))
}
