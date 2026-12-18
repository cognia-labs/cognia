/**
 * Where a device keeps its account sync secrets (protocol §3, §4.1): its
 * device keys, the epoch key chain, the rollback pin, and the record of being
 * removed. They live in the profile's secret store (`createKeyringStore`):
 * the OS keyring on the desktop, the Keychain / Keystore on a phone, the
 * encrypted Browser Vault on the web. Each is scoped to the local profile
 * AND the space, so two profiles never share a device identity.
 *
 * Nothing is written while values would not survive a restart (a locked
 * Browser Vault): a device that forgot its keys would have to enroll again.
 * Imported keys are cached in memory against the stored value, so another tab
 * forgetting the device is seen at once, and dropped as soon as the store
 * reports it is no longer persistent (the vault locked).
 */

import type { RegistryPin } from "@cognia/sync-protocol"
import { laterPin } from "@cognia/sync-protocol"

import {
  AccountSyncCryptoError,
  importDeviceKeys,
  parseDeviceKeyMaterial,
  parseKeyChain,
  serializeKeyChain,
  type DeviceKeyMaterial,
  type DeviceKeys,
  type EpochKeyChain,
} from "@/lib/account-sync/crypto"
import { createKeyringStore, type KeyringStore } from "@/lib/credentials/keyring-store"

export const ACCOUNT_SYNC_SECRET_NAMESPACE = "account-sync/v1"

export class AccountSyncVaultLockedError extends Error {
  readonly code = "vault_locked"
  constructor() {
    super("unlock this profile before using account sync")
    this.name = "AccountSyncVaultLockedError"
  }
}

/** Why and when this device stopped being part of the space (kept after its keys are gone). */
export interface RemovalRecord {
  at: number
  /** The revoke entry's sequence number. */
  seq: number
  /** The device that removed this one. */
  by: string
  /**
   * That device's name, opened while this device still held the key chain.
   * Absent when it could not be opened (the record never guesses a name).
   */
  byName?: string
  /** What this device did locally about the removal; absent until it acted (`RemovalDisposition`). */
  disposition?: RemovalDisposition
}

/**
 * What a removed device did on its own side (ADR-0215 §10), recorded with the
 * removal so the account page can still say so after the profile is opened
 * again. In every case sync stopped: the keys and key chain are gone, change
 * capture is disarmed and nothing is sent or received for the space. The
 * local content is never deleted here; deleting a profile is its own action
 * with its own confirmation.
 *
 * - `profile`
 *   - `locked`: the profile owning the keys was the one open in this runtime,
 *     still the same opening as when the removal was detected, and was locked.
 *   - `not-open`: another profile (or none) was open, or the open one changed
 *     meanwhile. Nothing was locked.
 *   - `device-managed`: the device's own workspace. It has no password and
 *     opens itself, so locking it would mean nothing: only sync stopped.
 * - `rememberedUnlock` ("unlock automatically on this device")
 *   - `withdrawn`: it was on and is now off; the next open asks for the password.
 *   - `off`: it was not on.
 *   - `not-applicable`: the device-managed workspace, which has no password to remember.
 *   - `failed`: it could not be turned off; the profile may still open without a prompt.
 *
 * A headless host acts on a removal without a disposition: it has no local
 * password, so its engine only stops (`data/headless-host.ts`).
 */
export interface RemovalDisposition {
  /** When this device acted, ms. */
  at: number
  profile: "locked" | "not-open" | "device-managed"
  rememberedUnlock: "withdrawn" | "off" | "not-applicable" | "failed"
}

const REMOVAL_PROFILE_OUTCOMES: ReadonlySet<string> = new Set<RemovalDisposition["profile"]>([
  "locked",
  "not-open",
  "device-managed",
])
const REMEMBERED_UNLOCK_OUTCOMES: ReadonlySet<string> = new Set<
  RemovalDisposition["rememberedUnlock"]
>(["withdrawn", "off", "not-applicable", "failed"])

export interface AccountSyncVaultScope {
  localAccountId: string
  spaceId: string
}

export interface AccountSyncVault {
  readonly scope: AccountSyncVaultScope
  /** Throws when secrets would not survive a restart. */
  assertAvailable(): void
  loadDeviceKeys(): Promise<DeviceKeys | null>
  /** Stores this device's keys; a removal record from an earlier enrollment is cleared. */
  saveDeviceKeys(material: DeviceKeyMaterial): Promise<DeviceKeys>
  loadKeyChain(): Promise<EpochKeyChain | null>
  saveKeyChain(chain: EpochKeyChain): Promise<void>
  loadPin(): Promise<RegistryPin | null>
  /** Moves the pin forward only. */
  advancePin(pin: RegistryPin): Promise<RegistryPin>
  loadRemoval(): Promise<RemovalRecord | null>
  /** Deletes the device keys and key chain, keeps the pin, records the removal. */
  forgetDevice(removal: RemovalRecord): Promise<void>
  /**
   * Stores what this device did about the removal with sequence `seq`. Writes
   * nothing and returns null when no such removal is recorded any more (the
   * device was added back since, which cleared the record).
   */
  recordRemovalDisposition(
    seq: number,
    disposition: RemovalDisposition
  ): Promise<RemovalRecord | null>
}

const memory = new Map<string, { raw: string; keys: DeviceKeys }>()
const cacheClearListeners = new Set<() => void>()

/** Register an in-memory cache that should reset alongside device key caches (e.g. tests). */
export function registerAccountSyncCacheClearer(listener: () => void): () => void {
  cacheClearListeners.add(listener)
  return () => {
    cacheClearListeners.delete(listener)
  }
}

/** Test seam. */
export function __clearAccountSyncKeyCache(): void {
  memory.clear()
  for (const listener of cacheClearListeners) listener()
}

function parseStoredRecord(raw: string, label: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>
  } catch {
    // Report a domain error below without retaining secret material.
  }
  throw new AccountSyncCryptoError("bad_key_material", "the stored " + label + " is not readable")
}

function parseDisposition(value: unknown): RemovalDisposition | undefined {
  if (value === undefined) return undefined
  const disposition = value as Partial<RemovalDisposition> | null
  if (
    !disposition ||
    typeof disposition !== "object" ||
    !Number.isSafeInteger(disposition.at) ||
    typeof disposition.profile !== "string" ||
    !REMOVAL_PROFILE_OUTCOMES.has(disposition.profile) ||
    typeof disposition.rememberedUnlock !== "string" ||
    !REMEMBERED_UNLOCK_OUTCOMES.has(disposition.rememberedUnlock)
  ) {
    throw new AccountSyncCryptoError(
      "bad_key_material",
      "the stored removal record is not readable"
    )
  }
  return {
    at: disposition.at!,
    profile: disposition.profile,
    rememberedUnlock: disposition.rememberedUnlock,
  } as RemovalDisposition
}

function parseRemoval(raw: string | null): RemovalRecord | null {
  if (!raw) return null
  const value = parseStoredRecord(raw, "removal record") as Partial<RemovalRecord>
  if (
    !Number.isSafeInteger(value.at) ||
    !Number.isSafeInteger(value.seq) ||
    typeof value.by !== "string" ||
    !value.by ||
    (value.byName !== undefined && (typeof value.byName !== "string" || !value.byName))
  ) {
    throw new AccountSyncCryptoError(
      "bad_key_material",
      "the stored removal record is not readable"
    )
  }
  const disposition = parseDisposition(value.disposition)
  return {
    at: value.at!,
    seq: value.seq!,
    by: value.by,
    ...(value.byName ? { byName: value.byName } : {}),
    ...(disposition ? { disposition } : {}),
  }
}

function parsePin(raw: string | null): RegistryPin | null {
  if (!raw) return null
  const value = parseStoredRecord(raw, "registry pin") as Partial<RegistryPin>
  if (
    typeof value.genesisHash !== "string" ||
    typeof value.hash !== "string" ||
    !Number.isSafeInteger(value.seq) ||
    !Number.isSafeInteger(value.epoch)
  ) {
    throw new AccountSyncCryptoError("bad_key_material", "the stored registry pin is not readable")
  }
  return value as RegistryPin
}

export function createAccountSyncVault(
  scope: AccountSyncVaultScope,
  store: KeyringStore = createKeyringStore(ACCOUNT_SYNC_SECRET_NAMESPACE)
): AccountSyncVault {
  const key = (name: string) => `${scope.localAccountId}:${scope.spaceId}:${name}`
  const cacheKey = key("device")

  function assertAvailable(): void {
    if (store.isPersistent?.() === false) {
      memory.delete(cacheKey)
      throw new AccountSyncVaultLockedError()
    }
  }

  return {
    scope,
    assertAvailable,

    async loadDeviceKeys() {
      assertAvailable()
      const raw = await store.load(key("device"))
      if (!raw) {
        memory.delete(cacheKey)
        return null
      }
      const cached = memory.get(cacheKey)
      if (cached?.raw === raw) return cached.keys
      const keys = await importDeviceKeys(
        parseDeviceKeyMaterial(parseStoredRecord(raw, "device key record"))
      )
      memory.set(cacheKey, { raw, keys })
      return keys
    },

    async saveDeviceKeys(material) {
      assertAvailable()
      const keys = await importDeviceKeys(material)
      const raw = JSON.stringify(material)
      await store.save(key("device"), raw)
      await store.delete(key("removed"))
      memory.set(cacheKey, { raw, keys })
      return keys
    },

    async loadKeyChain() {
      assertAvailable()
      const raw = await store.load(key("chain"))
      return raw ? parseKeyChain(raw) : null
    },

    async saveKeyChain(chain) {
      assertAvailable()
      await store.save(key("chain"), serializeKeyChain(chain))
    },

    async loadPin() {
      assertAvailable()
      return parsePin(await store.load(key("pin")))
    },

    async advancePin(pin) {
      assertAvailable()
      const next = laterPin(parsePin(await store.load(key("pin"))), pin)
      await store.save(key("pin"), JSON.stringify(next))
      return next
    },

    async loadRemoval() {
      assertAvailable()
      return parseRemoval(await store.load(key("removed")))
    },

    async forgetDevice(removal) {
      assertAvailable()
      await store.save(key("removed"), JSON.stringify(removal))
      await store.delete(key("device"))
      await store.delete(key("chain"))
      memory.delete(cacheKey)
    },

    async recordRemovalDisposition(seq, disposition) {
      assertAvailable()
      const current = parseRemoval(await store.load(key("removed")))
      if (!current || current.seq !== seq) return null
      const next: RemovalRecord = { ...current, disposition }
      await store.save(key("removed"), JSON.stringify(next))
      return next
    },
  }
}
