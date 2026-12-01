/**
 * Verifying the space from this device (protocol §4.1, §3.3).
 *
 * - `verifyRegistry` incrementally fetches entries after the last verified
 *   head (`?after=<seq>`) and folds only new tail entries via `validateAppend`
 *   when a matching verified snapshot is cached; otherwise it fetches and
 *   folds the full chain against this device's pin. A shorter or forked list
 *   is an integrity failure: it deletes nothing and trusts nothing, and the
 *   pin stays where it was.
 * - `currentKeyChain` gets this device's epoch keys: from the vault when they
 *   already cover the current epoch, otherwise by opening this device's
 *   envelope, which counts only if the signed list commits to the key.
 */

import {
  RegistryError,
  foldRegistry,
  pinFor,
  validateAppend,
  type FoldedRegistry,
  type HashedEntry,
  type RegistryPin,
  type RegistryState,
} from "@cognia/sync-protocol"

import {
  matchesCurrentEpoch,
  openEpochEnvelope,
  verifiedKeyChain,
  type DeviceKeys,
  type EpochKeyChain,
} from "@/lib/account-sync/crypto"

import type { SyncApi } from "./sync-api"
import { registerAccountSyncCacheClearer, type AccountSyncVault } from "./vault-store"

export class RegistryIntegrityError extends Error {
  constructor(
    readonly reason: RegistryError["code"],
    message: string
  ) {
    super(message)
    this.name = "RegistryIntegrityError"
  }
}

const verifiedCache = new Map<string, FoldedRegistry>()

export function __clearVerifiedRegistryCache(): void {
  verifiedCache.clear()
}

registerAccountSyncCacheClearer(__clearVerifiedRegistryCache)

function cacheKeyFor(vault: AccountSyncVault): string {
  return `${vault.scope.localAccountId}\u0000${vault.scope.spaceId}`
}

function cacheMatchesPin(
  cached: FoldedRegistry | undefined,
  spaceId: string,
  pin: RegistryPin | null
): cached is FoldedRegistry {
  if (!cached || !pin) return false
  if (cached.state.spaceId !== spaceId) return false
  if (cached.state.genesisHash !== pin.genesisHash) return false
  return cached.entries.length > pin.seq && cached.entries[pin.seq]?.hash === pin.hash
}

function entrySeqOf(element: unknown): number | null {
  if (typeof element !== "object" || element === null) return null
  const entry = (element as { entry?: { seq?: unknown } }).entry
  return typeof entry?.seq === "number" ? entry.seq : null
}

async function fetchPage(
  api: SyncApi,
  after: number
): Promise<{ entries: unknown[]; head: { seq: number; hash: string } | null | undefined }> {
  if (typeof api.registryPage === "function") return api.registryPage(after)
  return { entries: await api.registry(after), head: undefined }
}

async function foldFull(
  elements: readonly unknown[],
  spaceId: string,
  pin: RegistryPin | null
): Promise<FoldedRegistry | null> {
  try {
    return await foldRegistry(elements, { spaceId, pin })
  } catch (error) {
    if (error instanceof RegistryError) throw new RegistryIntegrityError(error.code, error.message)
    throw error
  }
}

/** The verified list, or null for an empty space this device never pinned. */
export async function verifyRegistry(
  api: SyncApi,
  vault: AccountSyncVault
): Promise<FoldedRegistry | null> {
  const pin = await vault.loadPin()
  const key = cacheKeyFor(vault)
  const cached = verifiedCache.get(key)

  if (cacheMatchesPin(cached, api.spaceId, pin)) {
    const after = cached.state.head.seq
    const page = await fetchPage(api, after)

    if (page.entries.length === 0) {
      if (page.head === null) {
        throw new RegistryIntegrityError("rollback", "the server returned an empty device list")
      }
      if (page.head !== undefined) {
        if (page.head.seq < pin!.seq) {
          throw new RegistryIntegrityError("rollback", "the server returned an older device list")
        }
        if (page.head.seq === pin!.seq && page.head.hash !== pin!.hash) {
          throw new RegistryIntegrityError(
            "fork",
            "the device list differs from the one this device verified"
          )
        }
        if (page.head.seq > after) {
          // Server claims a newer head but returned no tail entries: verify full chain.
          const full = await fetchPage(api, -1)
          const folded = await foldFull(full.entries, api.spaceId, pin)
          if (folded) {
            verifiedCache.set(key, folded)
            await vault.advancePin(pinFor(folded.state))
          }
          return folded
        }
      }
      return cached
    }

    // Server ignored `?after=` and returned the full list from genesis.
    if (entrySeqOf(page.entries[0]) === 0) {
      const folded = await foldFull(page.entries, api.spaceId, pin)
      if (folded) {
        verifiedCache.set(key, folded)
        await vault.advancePin(pinFor(folded.state))
      }
      return folded
    }

    // Fold only the newly appended tail entries on top of the verified snapshot.
    let state: RegistryState = cached.state
    const entries: HashedEntry[] = [...cached.entries]
    try {
      for (const element of page.entries) {
        const appended = await validateAppend(state, element, api.spaceId)
        state = appended.state
        entries.push({ signed: appended.signed, hash: appended.hash })
      }
    } catch (error) {
      if (error instanceof RegistryError && error.code === "bad_link") {
        // A broken link against our cached head may be a forked server chain;
        // re-fold from genesis against the pin so `fork` vs `bad_link` is exact.
        const full = await fetchPage(api, -1)
        const folded = await foldFull(full.entries, api.spaceId, pin)
        if (folded) {
          verifiedCache.set(key, folded)
          await vault.advancePin(pinFor(folded.state))
        }
        return folded
      }
      if (error instanceof RegistryError)
        throw new RegistryIntegrityError(error.code, error.message)
      throw error
    }
    if (state.pendingRecoveryRotate !== null) {
      throw new RegistryIntegrityError("incomplete_batch", "the chain ends inside a recovery batch")
    }
    if (entries.length <= pin!.seq) {
      throw new RegistryIntegrityError("rollback", "the server returned an older device list")
    }
    if (entries[pin!.seq]!.hash !== pin!.hash) {
      throw new RegistryIntegrityError(
        "fork",
        "the device list differs from the one this device verified"
      )
    }
    const folded: FoldedRegistry = { state, entries }
    verifiedCache.set(key, folded)
    await vault.advancePin(pinFor(folded.state))
    return folded
  }

  const elements = (await fetchPage(api, -1)).entries
  const folded = await foldFull(elements, api.spaceId, pin)
  if (folded) {
    verifiedCache.set(key, folded)
    await vault.advancePin(pinFor(folded.state))
  }
  return folded
}

/** This device's verified key chain for the list's current epoch. */
export async function currentKeyChain(
  api: SyncApi,
  vault: AccountSyncVault,
  state: RegistryState,
  device: DeviceKeys
): Promise<EpochKeyChain> {
  const stored = await vault.loadKeyChain()
  if (stored && (await matchesCurrentEpoch(state, stored))) return stored
  const envelope = await api.selfEnvelope(device)
  const key = await openEpochEnvelope(envelope, device.enc, {
    spaceId: state.spaceId,
    epoch: state.epoch,
    recipient: device.deviceId,
    recipientEncPub: device.encPub,
    keyCommit: state.keyCommits[state.epoch]!,
  })
  const chain = await verifiedKeyChain(state, key)
  await vault.saveKeyChain(chain)
  return chain
}
