/**
 * Web backend of the provider secret store (ADR-0256 §2).
 *
 * The browser has no OS keyring, and the generic `BrowserVaultStore` falls
 * back to process memory while no account vault is unlocked, which would drop
 * every provider key on reload. This store keeps two places instead:
 *
 *   - **Browser Vault**, while one is unlocked: the value is encrypted under the
 *     account master key, like every other vault secret.
 *   - **Device-wrapped IndexedDB** otherwise: AES-GCM ciphertext in its own
 *     database, under a NON-EXTRACTABLE key that also lives in IndexedDB. Script
 *     can use the key in place but cannot read its bytes, so an exported or
 *     copied database does not carry a usable credential. It does not defend
 *     against code running in the page; that is the same claim the quick-unlock
 *     device pepper makes (`lib/accounts/quick-unlock/device-pepper.ts`).
 *
 * A value written while the vault was locked is promoted into the vault the
 * first time it is read with the vault unlocked, and removed from the device
 * store only after the vault write succeeded.
 */

import Dexie, { type Table } from "dexie"

import type { KeyringStore } from "@/lib/credentials/keyring-store"
import { getActiveBrowserVault } from "@/lib/runtime/browser-vault"

export const DEVICE_WRAPPED_SECRETS_DB_NAME = "cognia-provider-secrets"
const DEVICE_KEY_ID = "device"
const VAULT_SECRET_PREFIX = "provider-secrets:"

interface DeviceKeyRow {
  id: string
  key: CryptoKey
}

interface WrappedSecretRow {
  name: string
  iv: Uint8Array
  ciphertext: Uint8Array
}

/** Copy into this realm: a structured clone may hand back another realm's buffer. */
function bytes(value: ArrayBufferLike | ArrayBufferView): Uint8Array<ArrayBuffer> {
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    const copy = new Uint8Array(view.byteLength)
    copy.set(view)
    return copy
  }
  if (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
  ) {
    const view = new Uint8Array(value)
    const copy = new Uint8Array(view.byteLength)
    copy.set(view)
    return copy
  }
  // Fallback for test environments whose `structuredClone` polyfill runs
  // JSON.parse(JSON.stringify(Uint8Array)), producing `{"0": ..., "1": ...}`.
  if (value && typeof value === "object") {
    const record = value as unknown as Record<string, unknown>
    const entries = Object.keys(record)
      .filter((key) => /^(?:0|[1-9]\d*)$/.test(key))
      .map((key) => [Number(key), record[key]] as const)
    if (entries.length > 0) {
      const length = Math.max(...entries.map(([index]) => index)) + 1
      const copy = new Uint8Array(length)
      for (const [index, byte] of entries) {
        if (typeof byte === "number") copy[index] = byte
      }
      return copy
    }
  }
  const view = new Uint8Array(value)
  const copy = new Uint8Array(view.byteLength)
  copy.set(view)
  return copy
}

class DeviceWrappedSecretsDb extends Dexie {
  keys!: Table<DeviceKeyRow, string>
  secrets!: Table<WrappedSecretRow, string>

  constructor() {
    super(DEVICE_WRAPPED_SECRETS_DB_NAME)
    this.version(1).stores({ keys: "id", secrets: "name" })
  }
}

let db: DeviceWrappedSecretsDb | null = null

function database(): DeviceWrappedSecretsDb {
  db ??= new DeviceWrappedSecretsDb()
  return db
}

function subtle(): SubtleCrypto {
  const crypto = globalThis.crypto
  if (!crypto?.subtle) {
    throw new Error("WebCrypto is unavailable, so provider credentials cannot be stored here.")
  }
  return crypto.subtle
}

let deviceKey: Promise<CryptoKey> | null = null

async function loadOrMintDeviceKey(): Promise<CryptoKey> {
  const existing = await database().keys.get(DEVICE_KEY_ID)
  if (existing) return existing.key
  const key = await subtle().generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ])
  try {
    await database().keys.add({ id: DEVICE_KEY_ID, key })
    return key
  } catch (error) {
    // Another tab minted one first; theirs is the key every tab must share.
    const raced = await database().keys.get(DEVICE_KEY_ID)
    if (raced) return raced.key
    throw error
  }
}

function getDeviceKey(): Promise<CryptoKey> {
  deviceKey ??= loadOrMintDeviceKey().catch((error: unknown) => {
    deviceKey = null
    throw error
  })
  return deviceKey
}

function additionalData(name: string): Uint8Array<ArrayBuffer> {
  return bytes(new TextEncoder().encode(`cognia.provider-secrets.v1:${name}`))
}

/** The device-wrapped half on its own: ciphertext in IndexedDB. */
export function createDeviceWrappedSecretStore(): KeyringStore {
  return {
    async save(name, value) {
      const key = await getDeviceKey()
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
      const ciphertext = await subtle().encrypt(
        { name: "AES-GCM", iv, additionalData: additionalData(name) },
        key,
        new TextEncoder().encode(value)
      )
      await database().secrets.put({ name, iv, ciphertext: new Uint8Array(ciphertext) })
    },
    async load(name) {
      const row = await database().secrets.get(name)
      if (!row) return null
      const key = await getDeviceKey()
      const plain = await subtle().decrypt(
        { name: "AES-GCM", iv: bytes(row.iv), additionalData: additionalData(name) },
        key,
        bytes(row.ciphertext)
      )
      return new TextDecoder().decode(plain)
    },
    async delete(name) {
      await database().secrets.delete(name)
    },
    isPersistent() {
      return true
    },
  }
}

const ACCOUNT_DB_PREFIX = "cognia-account-"

function matchesVaultAccount(name: string, vaultAccountId: string | undefined): boolean {
  if (!vaultAccountId || !name.startsWith(ACCOUNT_DB_PREFIX)) return true
  const prefix = `${ACCOUNT_DB_PREFIX}${vaultAccountId}`
  if (name === prefix) return true
  return (
    name.startsWith(`${prefix}-encrypted-v1`) ||
    name.startsWith(`${prefix}-target-`) ||
    name.startsWith(`${prefix}-fusion`)
  )
}

interface WebSecretEnvelope {
  __cogniaWebSecretV: 1
  clock: number
  op: "set" | "delete"
  value?: string
}

let lastEnvelopeClock = 0

function parseWebSecretEnvelope(raw: string | null): WebSecretEnvelope | null {
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as Partial<WebSecretEnvelope> | null
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.__cogniaWebSecretV === 1 &&
      typeof parsed.clock === "number" &&
      Number.isFinite(parsed.clock) &&
      ((parsed.op === "set" && typeof parsed.value === "string") || parsed.op === "delete")
    ) {
      return parsed as WebSecretEnvelope
    }
  } catch {
    // Fall through to legacy unwrapped string representation.
  }
  return { __cogniaWebSecretV: 1, clock: 0, op: "set", value: raw }
}

function nextEnvelopeClock(...existing: Array<WebSecretEnvelope | null>): number {
  let maxExisting = 0
  for (const entry of existing) {
    if (entry && entry.clock > maxExisting) maxExisting = entry.clock
  }
  lastEnvelopeClock = Math.max(Date.now(), lastEnvelopeClock + 1, maxExisting + 1)
  return lastEnvelopeClock
}

function serializeEnvelope(envelope: WebSecretEnvelope): string {
  return JSON.stringify(envelope)
}

/**
 * Vault while unlocked, device-wrapped otherwise (see the file comment).
 *
 * Every mutation carries a strictly monotonic clock and deletions while locked
 * leave a tombstone in the device store. On unlock, both stores are compared by
 * clock so a newer locked-state rotation or deletion always supersedes a stale
 * Vault copy (and a newer unlocked write from another tab supersedes a stale
 * device copy) without resurrecting old secrets across lock/unlock cycles.
 */
export function createWebProviderSecretStore(
  device: KeyringStore = createDeviceWrappedSecretStore(),
  options?: {
    vaultPrefix?: string
    accountIdForName?: (name: string) => string | undefined
  }
): KeyringStore {
  const prefix = options?.vaultPrefix ?? VAULT_SECRET_PREFIX
  const vaultName = (name: string) => `${prefix}${name}`
  const resolveVault = (name: string) => {
    const vault = getActiveBrowserVault()
    if (!vault) return null
    if (options?.accountIdForName) {
      const expected = options.accountIdForName(name)
      if (expected && vault.localAccountId && expected !== vault.localAccountId) return null
      return vault
    }
    return matchesVaultAccount(name, vault.localAccountId) ? vault : null
  }

  return {
    async save(name, value) {
      const vault = resolveVault(name)
      const deviceEntry = parseWebSecretEnvelope(await device.load(name))
      if (!vault) {
        const clock = nextEnvelopeClock(deviceEntry)
        await device.save(
          name,
          serializeEnvelope({ __cogniaWebSecretV: 1, clock, op: "set", value })
        )
        return
      }
      const vaultEntry = parseWebSecretEnvelope(await vault.loadSecret(vaultName(name)))
      const clock = nextEnvelopeClock(vaultEntry, deviceEntry)
      await vault.storeSecret(
        vaultName(name),
        serializeEnvelope({ __cogniaWebSecretV: 1, clock, op: "set", value })
      )
      await device.delete(name)
    },
    async load(name) {
      const vault = resolveVault(name)
      const deviceEntry = parseWebSecretEnvelope(await device.load(name))
      if (!vault) {
        if (!deviceEntry || deviceEntry.op === "delete") return null
        return deviceEntry.value ?? null
      }
      const vaultEntry = parseWebSecretEnvelope(await vault.loadSecret(vaultName(name)))
      if (deviceEntry) {
        const deviceWins = !vaultEntry || deviceEntry.clock > vaultEntry.clock
        if (deviceWins) {
          if (deviceEntry.op === "delete") {
            await vault.deleteSecret(vaultName(name))
            await device.delete(name)
            return null
          }
          await vault.storeSecret(vaultName(name), serializeEnvelope(deviceEntry))
          await device.delete(name)
          return deviceEntry.value ?? null
        }
        // Vault already holds an equal or newer revision (e.g. another unlocked
        // tab wrote after a locked tab, or a previous promotion crashed before
        // removing the device copy). Drop the superseded device entry.
        await device.delete(name)
      }
      if (!vaultEntry || vaultEntry.op === "delete") return null
      return vaultEntry.value ?? null
    },
    async delete(name) {
      const vault = resolveVault(name)
      const deviceEntry = parseWebSecretEnvelope(await device.load(name))
      if (!vault) {
        // Vault is locked: record a deletion tombstone so a stale Vault copy is
        // purged on the next unlock instead of resurfacing.
        const clock = nextEnvelopeClock(deviceEntry)
        await device.save(name, serializeEnvelope({ __cogniaWebSecretV: 1, clock, op: "delete" }))
        return
      }
      await vault.deleteSecret(vaultName(name))
      await device.delete(name)
    },
    isPersistent() {
      return true
    },
  }
}

/** Test hook: forget the cached connection, device key and envelope clock. */
export function __resetWebProviderSecretStoreForTesting(): void {
  db?.close()
  db = null
  deviceKey = null
  lastEnvelopeClock = 0
}
