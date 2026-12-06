/** @jest-environment jsdom */
/**
 * Generic keyring-store backend selection + round-trip. Mirrors the
 * battle-tested behaviour of `turn-credentials.ts` but parameterized by
 * namespace and storing opaque strings.
 */

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => false),
  isCapacitor: jest.fn(() => false),
  transport: { call: jest.fn() },
}))
jest.mock("@/lib/platform/detect", () => ({
  isHeadlessHost: jest.fn(() => false),
}))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@/lib/runtime/browser-vault", () => ({
  getActiveBrowserVault: jest.fn(() => null),
}))

import {
  __resetKeyringStoreForTesting,
  createKeyringStore,
  createLocalKeyringStore,
} from "./keyring-store"
import { isCapacitor, isTauri, transport } from "@/lib/tauri"
import { isHeadlessHost } from "@/lib/platform/detect"
import { invoke } from "@tauri-apps/api/core"
import { getActiveBrowserVault } from "@/lib/runtime/browser-vault"

const mockIsTauri = isTauri as jest.Mock
const mockIsCapacitor = isCapacitor as jest.Mock
const mockCall = transport.call as jest.Mock
const mockIsHeadless = isHeadlessHost as jest.Mock
const mockInvoke = invoke as jest.Mock
const mockGetActiveBrowserVault = getActiveBrowserVault as jest.Mock

beforeEach(() => {
  __resetKeyringStoreForTesting()
  mockIsTauri.mockReturnValue(false)
  mockIsCapacitor.mockReturnValue(false)
  mockCall.mockReset()
  mockIsHeadless.mockReturnValue(false)
  mockInvoke.mockReset()
  mockGetActiveBrowserVault.mockReturnValue(null)
})

describe("createKeyringStore — in-memory backend (web/dev fallback)", () => {
  it("round-trips save/load under a keyId", async () => {
    const store = createKeyringStore("ns-a")
    await store.save("k1", "value-1")
    expect(await store.load("k1")).toBe("value-1")
  })

  it("returns null for an absent keyId", async () => {
    const store = createKeyringStore("ns-a")
    expect(await store.load("missing")).toBeNull()
  })

  it("delete is idempotent", async () => {
    const store = createKeyringStore("ns-a")
    await store.save("k1", "v")
    await store.delete("k1")
    expect(await store.load("k1")).toBeNull()
    await store.delete("k1") // no throw
  })

  it("overwrite replaces the previous value", async () => {
    const store = createKeyringStore("ns-a")
    await store.save("k1", "old")
    await store.save("k1", "new")
    expect(await store.load("k1")).toBe("new")
  })

  it("isolates values across stores with different namespaces", async () => {
    const a = createKeyringStore("ns-a")
    const b = createKeyringStore("ns-b")
    await a.save("k1", "in-a")
    // Distinct namespaces stay isolated.
    expect(await b.load("k1")).toBeNull()
  })

  it("shares session fallback across instances of the same namespace within one account (F12)", async () => {
    const writer = createKeyringStore("mcp-shared")
    const reader = createKeyringStore("mcp-shared")
    await writer.save("k1", "session-val")
    expect(await reader.load("k1")).toBe("session-val")
  })

  it("never promotes account A's locked fallback secret into account B's Vault (F11)", async () => {
    const prevEnv = process.env.COGNIA_LOCAL_ACCOUNT_ID
    try {
      process.env.COGNIA_LOCAL_ACCOUNT_ID = "acct_a"
      const store = createKeyringStore("tts")
      await store.save("openai", "sk-account-a")

      // Switch active account to acct_b and unlock acct_b's Vault
      process.env.COGNIA_LOCAL_ACCOUNT_ID = "acct_b"
      const vaultB = {
        localAccountId: "acct_b",
        storeSecret: jest.fn(async () => undefined),
        loadSecret: jest.fn(async () => null),
        deleteSecret: jest.fn(async () => undefined),
      }
      mockGetActiveBrowserVault.mockReturnValue(vaultB)

      expect(await store.load("openai")).toBeNull()
      expect(vaultB.storeSecret).not.toHaveBeenCalled()

      // Even if acct_a is active while acct_b's Vault is erroneously mounted, refuse promotion
      process.env.COGNIA_LOCAL_ACCOUNT_ID = "acct_a"
      expect(await store.load("openai")).toBe("sk-account-a")
      expect(vaultB.storeSecret).not.toHaveBeenCalled()

      // Unlocking acct_a's own Vault promotes acct_a's secret cleanly
      const secretsA = new Map<string, string>()
      const vaultA = {
        localAccountId: "acct_a",
        storeSecret: jest.fn(async (k: string, v: string) => void secretsA.set(k, v)),
        loadSecret: jest.fn(async (k: string) => secretsA.get(k) ?? null),
        deleteSecret: jest.fn(async (k: string) => void secretsA.delete(k)),
      }
      mockGetActiveBrowserVault.mockReturnValue(vaultA)
      expect(await store.load("openai")).toBe("sk-account-a")
      expect(vaultA.storeSecret).toHaveBeenCalledWith("keyring:tts:openai", "sk-account-a")
    } finally {
      if (prevEnv === undefined) delete process.env.COGNIA_LOCAL_ACCOUNT_ID
      else process.env.COGNIA_LOCAL_ACCOUNT_ID = prevEnv
    }
  })

  it("lets a locked-state update or delete supersede a stale Vault entry on unlock (F1 sibling)", async () => {
    const secrets = new Map<string, string>()
    const vault = {
      localAccountId: "local_acct_a",
      storeSecret: jest.fn(async (k: string, v: string) => void secrets.set(k, v)),
      loadSecret: jest.fn(async (k: string) => secrets.get(k) ?? null),
      deleteSecret: jest.fn(async (k: string) => void secrets.delete(k)),
    }
    const store = createKeyringStore("tts")

    mockGetActiveBrowserVault.mockReturnValue(vault)
    await store.save("openai", "v1")

    // Lock, update to v2, unlock -> must read v2 and overwrite Vault
    mockGetActiveBrowserVault.mockReturnValue(null)
    await store.save("openai", "v2")
    mockGetActiveBrowserVault.mockReturnValue(vault)
    expect(await store.load("openai")).toBe("v2")
    expect(secrets.get("keyring:tts:openai")).toBe("v2")

    // Lock, delete, unlock -> must return null and purge Vault
    mockGetActiveBrowserVault.mockReturnValue(null)
    await store.delete("openai")
    mockGetActiveBrowserVault.mockReturnValue(vault)
    expect(await store.load("openai")).toBeNull()
    expect(secrets.has("keyring:tts:openai")).toBe(false)
  })
})

describe("createKeyringStore — encrypted Browser Vault backend", () => {
  it("persists namespaced secrets through the active vault", async () => {
    const secrets = new Map<string, string>()
    mockGetActiveBrowserVault.mockReturnValue({
      storeSecret: jest.fn(async (name: string, value: string) => secrets.set(name, value)),
      loadSecret: jest.fn(async (name: string) => secrets.get(name) ?? null),
      deleteSecret: jest.fn(async (name: string) => secrets.delete(name)),
    })

    const store = createKeyringStore("tts")
    expect(store.isPersistent?.()).toBe(true)
    await store.save("openai", "sk-secret")
    expect(await store.load("openai")).toBe("sk-secret")
    expect(secrets.get("keyring:tts:openai")).toBe("sk-secret")
    await store.delete("openai")
    expect(await store.load("openai")).toBeNull()
  })

  it("reports isPersistent() truthfully on cold start for a non-default account whose Vault is unlocked (F11)", () => {
    const prevEnv = process.env.COGNIA_LOCAL_ACCOUNT_ID
    try {
      delete process.env.COGNIA_LOCAL_ACCOUNT_ID
      __resetKeyringStoreForTesting()
      mockGetActiveBrowserVault.mockReturnValue({
        localAccountId: "acct_non_default",
        storeSecret: jest.fn(),
        loadSecret: jest.fn(),
        deleteSecret: jest.fn(),
      })
      const store = createKeyringStore("tts")
      expect(store.isPersistent?.()).toBe(true)

      // When the active account env explicitly disagrees with the mounted vault, report false.
      process.env.COGNIA_LOCAL_ACCOUNT_ID = "acct_other"
      expect(store.isPersistent?.()).toBe(false)
    } finally {
      if (prevEnv === undefined) delete process.env.COGNIA_LOCAL_ACCOUNT_ID
      else process.env.COGNIA_LOCAL_ACCOUNT_ID = prevEnv
    }
  })

  it("reports the memory fallback as session-only", () => {
    expect(createKeyringStore("tts").isPersistent?.()).toBe(false)
  })

  it("promotes a session value after the Browser Vault is unlocked", async () => {
    const store = createKeyringStore("tts")
    await store.save("openai", "session-secret")

    const secrets = new Map<string, string>()
    const vault = {
      storeSecret: jest.fn(async (name: string, value: string) => secrets.set(name, value)),
      loadSecret: jest.fn(async (name: string) => secrets.get(name) ?? null),
      deleteSecret: jest.fn(async (name: string) => secrets.delete(name)),
    }
    mockGetActiveBrowserVault.mockReturnValue(vault)

    await expect(store.load("openai")).resolves.toBe("session-secret")
    expect(vault.storeSecret).toHaveBeenCalledWith("keyring:tts:openai", "session-secret")
    await expect(store.load("openai")).resolves.toBe("session-secret")
    expect(vault.storeSecret).toHaveBeenCalledTimes(1)
  })
})

describe("createKeyringStore — Tauri OS keyring backend", () => {
  beforeEach(() => {
    mockIsTauri.mockReturnValue(true)
  })

  it("writes through secret_store_set with the namespace + key", async () => {
    mockCall.mockResolvedValue(undefined)
    const store = createKeyringStore("provider-ns")
    await store.save("k1", "tok")
    expect(mockCall).toHaveBeenCalledWith("secret_store_set", {
      input: { namespace: "provider-ns", key: "k1", value: "tok" },
    })
  })

  it("reads through secret_store_get and passes the value through", async () => {
    mockCall.mockResolvedValue("tok")
    const store = createKeyringStore("provider-ns")
    expect(await store.load("k1")).toBe("tok")
    expect(mockCall).toHaveBeenCalledWith("secret_store_get", {
      input: { namespace: "provider-ns", key: "k1" },
    })
  })

  it("maps an empty keyring read to null", async () => {
    mockCall.mockResolvedValue(null)
    const store = createKeyringStore("provider-ns")
    expect(await store.load("k1")).toBeNull()
  })

  it("clears through secret_store_delete", async () => {
    mockCall.mockResolvedValue(undefined)
    const store = createKeyringStore("provider-ns")
    await store.delete("k1")
    expect(mockCall).toHaveBeenCalledWith("secret_store_delete", {
      input: { namespace: "provider-ns", key: "k1" },
    })
  })
})

describe("createKeyringStore — headless encrypted server backend", () => {
  beforeEach(() => {
    mockIsHeadless.mockReturnValue(true)
  })

  it("uses the process transport generic keyring RPCs", async () => {
    mockCall
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("secret")
      .mockResolvedValueOnce(undefined)
    const store = createKeyringStore("webdav")

    await store.save("sync-passphrase", "secret")
    expect(await store.load("sync-passphrase")).toBe("secret")
    await store.delete("sync-passphrase")

    expect(mockCall.mock.calls).toEqual([
      [
        "secret_store_set",
        { input: { namespace: "webdav", key: "sync-passphrase", value: "secret" } },
      ],
      ["secret_store_get", { input: { namespace: "webdav", key: "sync-passphrase" } }],
      ["secret_store_delete", { input: { namespace: "webdav", key: "sync-passphrase" } }],
    ])
  })
})

describe("createLocalKeyringStore — non-routable Tauri keyring backend", () => {
  it("uses direct local invoke even when the global transport points elsewhere", async () => {
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockResolvedValue("local-token")
    mockCall.mockResolvedValue("remote-token")

    const store = createLocalKeyringStore("cognia-sites")
    expect(await store.load("cloudflare:account_1")).toBe("local-token")
    expect(mockInvoke).toHaveBeenCalledWith("secret_store_get", {
      input: {
        namespace: "cognia-sites",
        key: "cloudflare:account_1",
      },
    })
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("fails closed outside the local Tauri host", () => {
    mockIsTauri.mockReturnValue(false)
    expect(() => createLocalKeyringStore("cognia-sites")).toThrow("local Tauri")
  })
})

describe("createKeyringStore — Capacitor SecureStorage backend", () => {
  it("retries a failed plugin lookup without silently returning absent credentials", async () => {
    const realCap = (window as { Capacitor?: unknown }).Capacitor
    const failure = new Error("bridge initializing")
    const getPlugin = jest
      .fn()
      .mockImplementationOnce(() => {
        throw failure
      })
      .mockReturnValue({ get: async () => ({ value: "synthetic-secret" }) })
    try {
      const plugins = {}
      Object.defineProperty(plugins, "SecureStoragePlugin", { get: getPlugin })
      ;(window as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        Plugins: plugins,
      }
      const store = createKeyringStore("test")
      await expect(store.load("synthetic")).rejects.toBe(failure)
      await expect(store.load("synthetic")).resolves.toBe("synthetic-secret")
      expect(getPlugin).toHaveBeenCalledTimes(2)
    } finally {
      if (realCap === undefined) delete (window as { Capacitor?: unknown }).Capacitor
      else (window as { Capacitor?: unknown }).Capacitor = realCap
    }
  })

  it("surfaces native read and removal failures without treating credentials as absent", async () => {
    const realCap = (window as { Capacitor?: unknown }).Capacitor
    const failure = new Error("Secure storage read failed")
    try {
      ;(window as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          SecureStoragePlugin: {
            get: jest.fn().mockRejectedValue(failure),
            remove: jest.fn().mockRejectedValue(failure),
          },
        },
      }
      const store = createKeyringStore("test")
      await expect(store.load("synthetic")).rejects.toBe(failure)
      await expect(store.delete("synthetic")).rejects.toBe(failure)
    } finally {
      if (realCap === undefined) delete (window as { Capacitor?: unknown }).Capacitor
      else (window as { Capacitor?: unknown }).Capacitor = realCap
    }
  })

  beforeEach(() => {
    mockIsCapacitor.mockReturnValue(true)
  })

  it("persists through window.Capacitor.Plugins.SecureStoragePlugin under a namespaced key", async () => {
    const realCap = (window as { Capacitor?: unknown }).Capacitor
    const secure = new Map<string, string>()
    try {
      ;(
        window as unknown as {
          Capacitor: { isNativePlatform: () => boolean; Plugins: Record<string, unknown> }
        }
      ).Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          SecureStoragePlugin: {
            async set(opts: { key: string; value: string }) {
              secure.set(opts.key, opts.value)
              return { value: true }
            },
            async get(opts: { key: string }) {
              if (!secure.has(opts.key)) throw new Error("Item with given key does not exist")
              return { value: secure.get(opts.key)! }
            },
            async remove(opts: { key: string }) {
              secure.delete(opts.key)
              return { value: true }
            },
          },
        },
      }
      const store = createKeyringStore("webrtc-turn-provider")
      await store.save("k-dev", "secret-token")
      expect(secure.get("webrtc-turn-provider.k-dev")).toBe("secret-token")
      expect(await store.load("k-dev")).toBe("secret-token")
      await store.delete("k-dev")
      expect(await store.load("k-dev")).toBeNull()
    } finally {
      if (realCap === undefined) delete (window as { Capacitor?: unknown }).Capacitor
      else (window as { Capacitor?: unknown }).Capacitor = realCap
    }
  })
})
