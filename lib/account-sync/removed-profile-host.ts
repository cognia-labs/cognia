/**
 * The app's side of a removed device's profile (ADR-0215 §10): binds
 * `RemovedProfileHost` (`enrollment/revoked.ts`) to the local account store,
 * so the framework-free removal handling shared with the CLI and the
 * headless host can withdraw "unlock automatically on this device", lock the
 * open profile and disarm capture in the app.
 *
 * Kept out of `enrollment/` because the CLI loads that through its barrel and
 * must not load the app's account store.
 */

import { isDeviceManagedAccount, isRememberedOnDevice } from "@/lib/accounts/desktop-local-account"
import { useAccountStore, type AccountStore } from "@/stores/account/account-store"

import type { AccountSyncCaptureState } from "./data/types"
import { disarm } from "./data/join"
import { ownAccountDatabase } from "./data/own-database"
import type { RemovedProfileHost } from "./enrollment/revoked"

export interface RemovedProfileHostDeps {
  store?: Pick<AccountStore, "getState">
  ownDatabase?: typeof ownAccountDatabase
}

export function appRemovedProfileHost(deps: RemovedProfileHostDeps = {}): RemovedProfileHost {
  const store = deps.store ?? useAccountStore
  const ownDatabase = deps.ownDatabase ?? ownAccountDatabase
  return {
    profile(localAccountId) {
      const account = store.getState().accounts.find((entry) => entry.id === localAccountId)
      if (!account) return null
      return {
        deviceManaged: isDeviceManagedAccount(account),
        remembered: isRememberedOnDevice(account),
      }
    },

    async withdrawRememberedUnlock(localAccountId) {
      await store.getState().setRememberOnDevice(localAccountId, false)
    },

    openProfile() {
      const state = store.getState()
      const open = state.unlockedAccountId
      if (!open || state.locked || state.activeAccountId !== open) return null
      return { localAccountId: open, revision: state.accountRevision }
    },

    lock: () => store.getState().lock(),

    async stopCapture(localAccountId, spaceId) {
      // Only the profile's own database captures for it, and only while open here.
      const db = ownDatabase(localAccountId)
      if (!db) return
      const capture = (await db.accountSyncState.get("capture")) as
        AccountSyncCaptureState | undefined
      if (capture?.spaceId === spaceId) await disarm(db)
    },
  }
}
