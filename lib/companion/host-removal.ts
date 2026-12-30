"use client"

import Dexie from "dexie"

import { settlePendingAccountWrites } from "@/lib/accounts/pending-write-flush"
import { removeRecentServer } from "@/lib/connectivity/recent-servers"
import { activeDatabaseName, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { clearActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import {
  runRuntimeTargetTransition,
  runRuntimeTargetTransitionPhase,
} from "@/lib/runtime/runtime-target-lifecycle"
import { switchAccountRuntimeTarget } from "@/lib/runtime/account-runtime-target"
import {
  DEFAULT_STANDALONE_TARGET_ID,
  RuntimeTargetRegistry,
  deleteRuntimeTargetDatabases,
} from "@/lib/runtime/target-registry"
import { setRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { suspendCompanionTransport } from "@/lib/tauri/transport-companion"
import {
  companionCredentialBook,
  hostKeyOf,
  toCompanionConfig,
  type CompanionCredentialBook,
  type CompanionHostRecord,
} from "./credential-book"
import { deleteDatabaseAndSecrets } from "@/lib/settings/provider-secret-store"
import { revokeCompanionDevice } from "./device-revocation"
import { switchCompanionHost, type CompanionClientPlatform } from "./host-orchestration"

export interface RemoveCompanionHostInput {
  localAccountId: string
  hostId: string
  platform: CompanionClientPlatform
  fallbackHostId?: string
}

export interface HostRemovalDependencies {
  book: CompanionCredentialBook
  switchHost(input: {
    accountId: string
    hostId: string
    platform: CompanionClientPlatform
  }): Promise<unknown>
  switchWebStandalone(localAccountId: string): Promise<unknown>
  quiesceSoleMobile(localAccountId: string, hostId: string): Promise<void>
  revoke: typeof revokeCompanionDevice
  activeRuntimeTargetId(localAccountId: string): Promise<string | null>
  deleteRuntimeTarget(localAccountId: string, hostId: string): Promise<void>
  deleteActiveRuntimeTarget(localAccountId: string, hostId: string): Promise<void>
  deleteDatabase(name: string): Promise<void>
  databaseExists(name: string): Promise<boolean>
  removeRecentAlias(baseUrl: string): void
  enterUnpaired(): Promise<void>
}

/**
 * Remote-first completion: no local record is erased until revocation is
 * confirmed — or until it is established that there is nothing to revoke with,
 * which is the only case that skips the remote leg.
 */
export async function removeCompanionHost(
  input: RemoveCompanionHostInput,
  dependencies?: HostRemovalDependencies
): Promise<void> {
  const registry = dependencies ? null : new RuntimeTargetRegistry()
  const deps = dependencies ?? productionDependencies(registry!)
  try {
    const key = { accountNamespace: input.localAccountId, hostId: input.hostId }
    const [record, active, hosts] = await Promise.all([
      deps.book.get(key),
      deps.book.getActive(input.localAccountId),
      deps.book.list(input.localAccountId),
    ])
    // A runtime target can outlive its book record — a pairing whose activation
    // failed used to leave one behind, and that row is what the Host picker
    // lists. Refusing here is what stranded such an entry: switching to it and
    // removing it answered the same "is not paired", and deleting the row by
    // hand in devtools was the only way out. There is no identity to revoke and
    // no secret to revoke it with, so a local forget is the only honest
    // completion.
    if (!record) {
      await forgetRuntimeTargetOnly(input, deps)
      return
    }
    // A locked Vault throws rather than resolving null, so a null credential
    // means the secret is genuinely gone — not merely out of reach. Removal
    // still finishes locally, but nothing is revoked remotely.
    const credential = await deps.book.loadCredential(key)
    const removingActive = active?.hostId === record.hostId
    const alternatives = hosts.filter((host) => host.hostId !== record.hostId)

    if (removingActive && alternatives.length > 0) {
      if (!input.fallbackHostId) throw new Error("A fallback Host is required before removal.")
      if (!alternatives.some((host) => host.hostId === input.fallbackHostId)) {
        throw new Error("The selected fallback Host is not paired.")
      }
      await deps.switchHost({
        accountId: input.localAccountId,
        hostId: input.fallbackHostId,
        platform: input.platform,
      })
    } else if (removingActive && input.platform === "web") {
      await deps.switchWebStandalone(input.localAccountId)
    }

    if (credential) {
      const config = await toCompanionConfig(record, credential)
      await deps.revoke(config)
    }

    // Only confirmed revocation — or a credential that no longer exists to
    // revoke with — reaches this point. Target DB deletion removes mirrors,
    // cursors, pending/sending/retry/dead-letter queue rows together.
    if (removingActive && input.platform === "mobile" && alternatives.length === 0) {
      await removeSoleMobileTarget(input, deps, record)
      return
    }
    await deps.deleteRuntimeTarget(input.localAccountId, input.hostId)
    await deleteHostDatabases(input, deps)
    await deps.book.remove(hostKeyOf(record))
    deps.removeRecentAlias(record.endpoints.baseUrl)
  } finally {
    registry?.close()
  }
}

/**
 * Clear a runtime target whose book record is already gone.
 *
 * Only the registry row and the target database are left to erase: there is no
 * record to remove, no base URL to drop from the recent-server list, and
 * nothing to revoke. `deleteTarget` refuses to remove the target the active
 * pointer names, so an orphan that is somehow still active is cleared through
 * the pointer-aware paths the sole-Host removal already uses.
 */
async function forgetRuntimeTargetOnly(
  input: RemoveCompanionHostInput,
  deps: HostRemovalDependencies
): Promise<void> {
  const wasActive = (await deps.activeRuntimeTargetId(input.localAccountId)) === input.hostId
  if (wasActive && input.platform === "mobile") {
    await removeSoleMobileTarget(input, deps)
    return
  }
  if (wasActive) await deps.switchWebStandalone(input.localAccountId)
  await deps.deleteRuntimeTarget(input.localAccountId, input.hostId)
  await deleteHostDatabases(input, deps)
}

async function removeSoleMobileTarget(
  input: RemoveCompanionHostInput,
  deps: HostRemovalDependencies,
  record?: CompanionHostRecord
): Promise<void> {
  await runRuntimeTargetTransition(async () => {
    try {
      try {
        await deps.quiesceSoleMobile(input.localAccountId, input.hostId)
        if (record) await deps.book.clearActive?.(input.localAccountId, input.hostId)
        await deps.deleteActiveRuntimeTarget(input.localAccountId, input.hostId)
      } finally {
        await settlePendingAccountWrites()
      }
      await deleteHostDatabases(input, deps)
      if (record) {
        await deps.book.remove(hostKeyOf(record))
        deps.removeRecentAlias(record.endpoints.baseUrl)
      }
    } finally {
      await deps.enterUnpaired()
    }
  })
}

/**
 * Delete and verify every database of the Host's runtime target: the plaintext
 * name, the encrypted database the window actually ran against, and the
 * Router + Fusion ledger beside it. Deleting only the plaintext name left the
 * Host's mirrors, queues and ledger rows behind on the device.
 */
async function deleteHostDatabases(
  input: RemoveCompanionHostInput,
  deps: HostRemovalDependencies
): Promise<void> {
  await deleteRuntimeTargetDatabases(
    input.localAccountId,
    input.hostId,
    { deleteDatabase: deps.deleteDatabase, databaseExists: deps.databaseExists },
    "Companion Host database"
  )
}

/**
 * Delete one database of a removed Host. A phone still has its sole Host's
 * database selected here, and any read through that selection creates the
 * database again right after the delete, so the selection goes first.
 */
export async function deleteHostDatabase(name: string): Promise<void> {
  if (activeDatabaseName() === name) clearAccountDatabaseSelection()
  await deleteDatabaseAndSecrets(name)
}

function productionDependencies(registry: RuntimeTargetRegistry): HostRemovalDependencies {
  return {
    book: companionCredentialBook(),
    switchHost: switchCompanionHost,
    switchWebStandalone: (localAccountId) =>
      switchAccountRuntimeTarget(localAccountId, DEFAULT_STANDALONE_TARGET_ID),
    quiesceSoleMobile: async (localAccountId, hostId) => {
      const transition = {
        accountId: localAccountId,
        fromTargetId: hostId,
        toTargetId: "mobile-unpaired",
      }
      await runRuntimeTargetTransitionPhase("finalize-captures", transition)
      await runRuntimeTargetTransitionPhase("release-subscriptions", transition)
    },
    revoke: revokeCompanionDevice,
    activeRuntimeTargetId: async (localAccountId) =>
      (await registry.getActiveTarget(localAccountId))?.id ?? null,
    deleteRuntimeTarget: (localAccountId, hostId) => registry.deleteTarget(localAccountId, hostId),
    deleteActiveRuntimeTarget: (localAccountId, hostId) =>
      registry.deleteActiveTarget(localAccountId, hostId),
    deleteDatabase: deleteHostDatabase,
    databaseExists: (name) => Dexie.exists(name),
    removeRecentAlias: removeRecentServer,
    enterUnpaired: async () => {
      clearActiveRuntimeTargetContext()
      clearAccountDatabaseSelection()
      await suspendCompanionTransport()
      setRuntimeSnapshot({ target: null, vaultState: "unavailable", connectionState: "offline" })
    },
  }
}
