// Names of the secrets the backup and subscription syncs keep in the keyring.
//
// The keyring is shared by every account on this device. Each entry is named
// after the database whose settings hold the server it belongs to, so one
// account is never signed in, or its data opened, with another's secret, and
// deleting the database can remove its entries.

import { clearSecret, type KeyringRef } from "./index"

const SYNC_SECRETS = ["server-password", "sync-passphrase", "subscription-passphrase"] as const

export type SyncSecret = (typeof SYNC_SECRETS)[number]

export function syncSecretRef(secret: SyncSecret, databaseName: string): KeyringRef {
  return { namespace: "webdav-sync", key: `${secret}:${databaseName}` }
}

/**
 * Remove the sync secrets of each database, except those in `keep`. The
 * databases for which one could not be removed are returned, not thrown.
 */
export async function forgetSyncSecretsForDatabases(
  databaseNames: Iterable<string>,
  keep: readonly SyncSecret[] = []
): Promise<{ failed: string[] }> {
  const failed = new Set<string>()
  for (const databaseName of new Set(databaseNames)) {
    for (const secret of SYNC_SECRETS) {
      if (keep.includes(secret)) continue
      try {
        await clearSecret(syncSecretRef(secret, databaseName), { strict: true })
      } catch {
        failed.add(databaseName)
      }
    }
  }
  return { failed: [...failed] }
}
