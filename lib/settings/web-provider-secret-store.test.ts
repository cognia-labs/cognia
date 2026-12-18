import "fake-indexeddb/auto"
import Dexie from "dexie"

import type { KeyringStore } from "@/lib/credentials/keyring-store"

const mockGetActiveBrowserVault = jest.fn()
const mockDeleteBrowserVaultSecretsByPrefix = jest.fn<Promise<number>, [string, string]>(
  async () => 0
)
jest.mock("@/lib/runtime/browser-vault", () => ({
  getActiveBrowserVault: () => mockGetActiveBrowserVault(),
  deleteBrowserVaultSecretsByPrefix: (accountId: string, prefix: string) =>
    mockDeleteBrowserVaultSecretsByPrefix(accountId, prefix),
}))

import {
  DEVICE_WRAPPED_SECRETS_DB_NAME,
  __resetWebProviderSecretStoreForTesting,
  createDeviceWrappedSecretStore,
  createWebProviderSecretStore,
  deleteWebSecretsByPrefix,
} from "./web-provider-secret-store"

const SECRET = "sk-synthetic-web-secret"

function fakeVault(localAccountId = "acct_a") {
  const values = new Map<string, string>()
  return {
    localAccountId,
    values,
    storeSecret: jest.fn(async (name: string, value: string) => void values.set(name, value)),
    loadSecret: jest.fn(async (name: string) => values.get(name) ?? null),
    deleteSecret: jest.fn(async (name: string) => void values.delete(name)),
  }
}

beforeEach(async () => {
  __resetWebProviderSecretStoreForTesting()
  await Dexie.delete(DEVICE_WRAPPED_SECRETS_DB_NAME)
  mockGetActiveBrowserVault.mockReturnValue(null)
  mockDeleteBrowserVaultSecretsByPrefix.mockReset().mockResolvedValue(0)
})

describe("device-wrapped secret store", () => {
  it("round-trips a value and stores only ciphertext", async () => {
    const store = createDeviceWrappedSecretStore()
    await store.save("db-a", SECRET)
    expect(await store.load("db-a")).toBe(SECRET)

    const raw = new Dexie(DEVICE_WRAPPED_SECRETS_DB_NAME)
    await raw.open()
    const row = (await raw.table("secrets").get("db-a")) as { ciphertext: Uint8Array }
    raw.close()
    expect(Buffer.from(row.ciphertext).toString("utf8")).not.toContain(SECRET)
  })

  it("keeps values across a reload of the module state", async () => {
    await createDeviceWrappedSecretStore().save("db-a", SECRET)
    __resetWebProviderSecretStoreForTesting()
    expect(await createDeviceWrappedSecretStore().load("db-a")).toBe(SECRET)
  })

  it("binds each ciphertext to its entry name", async () => {
    const store = createDeviceWrappedSecretStore()
    await store.save("db-a", SECRET)
    const raw = new Dexie(DEVICE_WRAPPED_SECRETS_DB_NAME)
    await raw.open()
    const row = await raw.table("secrets").get("db-a")
    await raw.table("secrets").put({ ...row, name: "db-b" })
    raw.close()
    await expect(store.load("db-b")).rejects.toBeDefined()
  })

  it("deletes and reports a missing entry as null", async () => {
    const store = createDeviceWrappedSecretStore()
    await store.save("db-a", SECRET)
    await store.delete("db-a")
    expect(await store.load("db-a")).toBeNull()
  })
})

describe("web provider secret store", () => {
  function memoryDevice(): KeyringStore & { values: Map<string, string> } {
    const values = new Map<string, string>()
    return {
      values,
      save: async (k, v) => void values.set(k, v),
      load: async (k) => values.get(k) ?? null,
      delete: async (k) => void values.delete(k),
    }
  }

  it("uses the device store while no vault is unlocked", async () => {
    const device = memoryDevice()
    const store = createWebProviderSecretStore(device)
    await store.save("db-a", SECRET)
    expect(device.values.has("db-a")).toBe(true)
    expect(await store.load("db-a")).toBe(SECRET)
  })

  it("writes into the unlocked vault and clears the device copy", async () => {
    const device = memoryDevice()
    device.values.set("db-a", "stale")
    const vault = fakeVault()
    mockGetActiveBrowserVault.mockReturnValue(vault)
    const store = createWebProviderSecretStore(device)
    await store.save("db-a", SECRET)
    expect(vault.values.has("provider-secrets:db-a")).toBe(true)
    expect(device.values.has("db-a")).toBe(false)
    expect(await store.load("db-a")).toBe(SECRET)
  })

  it("promotes a value written while locked into the vault on the next read", async () => {
    const device = memoryDevice()
    const store = createWebProviderSecretStore(device)
    await store.save("db-a", SECRET)

    const vault = fakeVault()
    mockGetActiveBrowserVault.mockReturnValue(vault)
    expect(await store.load("db-a")).toBe(SECRET)
    expect(vault.values.has("provider-secrets:db-a")).toBe(true)
    expect(device.values.has("db-a")).toBe(false)
  })

  it("deletes from both places", async () => {
    const device = memoryDevice()
    device.values.set("db-a", SECRET)
    const vault = fakeVault()
    vault.values.set("provider-secrets:db-a", SECRET)
    mockGetActiveBrowserVault.mockReturnValue(vault)
    await createWebProviderSecretStore(device).delete("db-a")
    expect(device.values.size + vault.values.size).toBe(0)
  })

  it("supersedes an older Vault value when rotated while locked (F1)", async () => {
    const device = memoryDevice()
    const vault = fakeVault("acct_a")
    const store = createWebProviderSecretStore(device)

    mockGetActiveBrowserVault.mockReturnValue(vault)
    await store.save("db-a", "v1-secret")
    expect(await store.load("db-a")).toBe("v1-secret")

    // Lock vault and rotate to v2
    mockGetActiveBrowserVault.mockReturnValue(null)
    await store.save("db-a", "v2-secret")
    expect(await store.load("db-a")).toBe("v2-secret")

    // Re-unlock: must return v2, promote v2 into Vault, and clear device copy
    mockGetActiveBrowserVault.mockReturnValue(vault)
    expect(await store.load("db-a")).toBe("v2-secret")
    expect(device.values.has("db-a")).toBe(false)
    expect(await createWebProviderSecretStore(device).load("db-a")).toBe("v2-secret")
  })

  it("purges an older Vault copy when deleted while locked (F1)", async () => {
    const device = memoryDevice()
    const vault = fakeVault("acct_a")
    const store = createWebProviderSecretStore(device)

    mockGetActiveBrowserVault.mockReturnValue(vault)
    await store.save("db-a", "v1-secret")

    // Lock vault and delete
    mockGetActiveBrowserVault.mockReturnValue(null)
    await store.delete("db-a")
    expect(await store.load("db-a")).toBeNull()

    // Re-unlock: tombstone removes stale Vault entry instead of resurfacing v1
    mockGetActiveBrowserVault.mockReturnValue(vault)
    expect(await store.load("db-a")).toBeNull()
    expect(vault.values.has("provider-secrets:db-a")).toBe(false)
    expect(device.values.has("db-a")).toBe(false)
  })

  it("keeps a newer unlocked write over an older stale device copy (F1)", async () => {
    const device = memoryDevice()
    const vault = fakeVault("acct_a")
    const store = createWebProviderSecretStore(device)

    mockGetActiveBrowserVault.mockReturnValue(null)
    await store.save("db-a", "v2-locked")
    const staleDeviceSnapshot = device.values.get("db-a")!

    // Another unlocked tab writes v3 with a strictly newer clock
    mockGetActiveBrowserVault.mockReturnValue(vault)
    await store.save("db-a", "v3-unlocked")
    // Simulate a late stale device entry surviving
    device.values.set("db-a", staleDeviceSnapshot)

    expect(await store.load("db-a")).toBe("v3-unlocked")
    expect(device.values.has("db-a")).toBe(false)
  })

  it("refuses to write or promote acct_a provider secrets into acct_b's Vault (F13)", async () => {
    const device = memoryDevice()
    const vaultB = fakeVault("acct_b")
    mockGetActiveBrowserVault.mockReturnValue(vaultB)
    const store = createWebProviderSecretStore(device)

    await store.save("cognia-account-acct_a-encrypted-v1", SECRET)
    expect(vaultB.storeSecret).not.toHaveBeenCalled()
    expect(device.values.has("cognia-account-acct_a-encrypted-v1")).toBe(true)

    expect(await store.load("cognia-account-acct_a-encrypted-v1")).toBe(SECRET)
    expect(vaultB.storeSecret).not.toHaveBeenCalled()

    const vaultA = fakeVault("acct_a")
    mockGetActiveBrowserVault.mockReturnValue(vaultA)
    expect(await store.load("cognia-account-acct_a-encrypted-v1")).toBe(SECRET)
    expect(vaultA.values.has("provider-secrets:cognia-account-acct_a-encrypted-v1")).toBe(true)
    expect(device.values.has("cognia-account-acct_a-encrypted-v1")).toBe(false)
  })

  it("deletes device-wrapped and vault entries matching a prefix (F5)", async () => {
    const device = createDeviceWrappedSecretStore()
    const vault = fakeVault("acct_a")
    mockGetActiveBrowserVault.mockReturnValue(vault)
    await device.save(
      "mcp-account:acct_a:s1",
      JSON.stringify({ __cogniaWebSecretV: 1, clock: 1, op: "set", value: "v1" })
    )
    await device.save(
      "mcp-account:acct_b:s2",
      JSON.stringify({ __cogniaWebSecretV: 1, clock: 1, op: "set", value: "v2" })
    )
    await vault.storeSecret("keyring:mcp-credentials/v1:mcp-account:acct_a:s1", "v1")

    const removed = await deleteWebSecretsByPrefix("mcp-account:acct_a:", {
      vaultPrefix: "keyring:mcp-credentials/v1:",
      localAccountId: "acct_a",
    })
    expect(removed).toBe(1)
    expect(await device.load("mcp-account:acct_a:s1")).toBeNull()
    expect(await device.load("mcp-account:acct_b:s2")).not.toBeNull()
    expect(vault.values.has("keyring:mcp-credentials/v1:mcp-account:acct_a:s1")).toBe(false)

    // Also purges vault-only entries written while unlocked (no device row present) (F5/B4)
    const vaultWithPrefix = {
      ...vault,
      deleteSecretsByPrefix: jest.fn(async (p: string) => {
        let count = 0
        for (const key of [...vault.values.keys()]) {
          if (key.startsWith(p)) {
            vault.values.delete(key)
            count += 1
          }
        }
        return count
      }),
    }
    vault.values.set("keyring:mcp-credentials/v1:mcp-account:acct_a:vault-only", "v-secret")
    mockGetActiveBrowserVault.mockReturnValue(vaultWithPrefix)
    const vaultRemoved = await deleteWebSecretsByPrefix("mcp-account:acct_a:", {
      vaultPrefix: "keyring:mcp-credentials/v1:",
      localAccountId: "acct_a",
    })
    expect(vaultRemoved).toBe(1)
    expect(vault.values.has("keyring:mcp-credentials/v1:mcp-account:acct_a:vault-only")).toBe(false)

    // Locked vault: deletes vault-only rows directly via BrowserVaultRepository without unlocking (F5)
    mockGetActiveBrowserVault.mockReturnValue(null)
    await device.save("mcp-account:acct_a:locked-dev", "v-dev")
    mockDeleteBrowserVaultSecretsByPrefix.mockResolvedValueOnce(2)
    const lockedRemoved = await deleteWebSecretsByPrefix("mcp-account:acct_a:", {
      vaultPrefix: "keyring:mcp-credentials/v1:",
      localAccountId: "acct_a",
    })
    expect(mockDeleteBrowserVaultSecretsByPrefix).toHaveBeenCalledWith(
      "acct_a",
      "keyring:mcp-credentials/v1:mcp-account:acct_a:"
    )
    expect(lockedRemoved).toBe(3)
    expect(await device.load("mcp-account:acct_a:locked-dev")).toBeNull()
  })

  it("keeps locked rotations ahead of prior Vault writes even when Date.now() jumps backward (F1)", async () => {
    const device = memoryDevice()
    const vault = fakeVault()
    const backing = new Map<string, string>()
    const hadWindow = "window" in globalThis
    const originalWindow = (globalThis as { window?: unknown }).window
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => backing.get(k) ?? null,
          setItem: (k: string, v: string) => void backing.set(k, v),
          removeItem: (k: string) => void backing.delete(k),
        },
      },
    })
    const nowSpy = jest.spyOn(Date, "now")
    try {
      nowSpy.mockReturnValue(2_000_000)
      mockGetActiveBrowserVault.mockReturnValue(vault)
      const store = createWebProviderSecretStore(device)
      await store.save("db-skew", "v1-unlocked")

      // Simulate NTP backward clock jump while locked
      nowSpy.mockReturnValue(1_000_000)
      mockGetActiveBrowserVault.mockReturnValue(null)
      await store.save("db-skew", "v2-locked-after-skew")

      // Unlock again: v2 must supersede v1 despite backward Date.now()
      mockGetActiveBrowserVault.mockReturnValue(vault)
      expect(await store.load("db-skew")).toBe("v2-locked-after-skew")
    } finally {
      nowSpy.mockRestore()
      if (hadWindow) {
        Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow })
      } else {
        delete (globalThis as { window?: unknown }).window
      }
    }
  })
})
