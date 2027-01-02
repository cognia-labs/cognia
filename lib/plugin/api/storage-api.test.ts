/** @jest-environment jsdom */
/**
 * Plugin Storage API Tests
 */

import "fake-indexeddb/auto"
import { getDb, __resetDbForTesting } from "@/lib/db/schema"
import { deletePlugin, upsertPlugin } from "@/lib/db/plugins"
import {
  serializeSources,
  restoreMultiSnapshot,
  type DbLike,
  type SnapshotSource,
} from "@/cli/src/db/snapshot"
let headless = false
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => headless,
}))

// Mock crypto-helpers to avoid Web Crypto API dependency in jsdom
jest.mock("./crypto-helpers", () => {
  // Simple XOR-based mock encryption for testing (not real crypto)
  const keys = new Map<string, string>()
  return {
    deriveInstallKey: jest.fn(async (pluginId: string) => {
      const key = `mock-install-key-${pluginId}`
      keys.set(key, pluginId)
      return key
    }),
    encrypt: jest.fn(async (data: string, _key: string) => {
      return Buffer.from(data).toString("base64")
    }),
    decrypt: jest.fn(async (encrypted: string, _key: string) => {
      return Buffer.from(encrypted, "base64").toString("utf-8")
    }),
  }
})

import {
  createStorageAPI,
  purgePluginStoredValues,
  getAllPluginStorageUsage,
  inspectPluginBrowserData,
  pluginSettingsStorageKey,
  purgePluginAccountData,
  readPluginSettings,
  writePluginSettings,
} from "./storage-api"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  activatePluginRuntimeAccount,
  clearPluginRuntimeAccount,
} from "../security/account-runtime-gate"

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value
    },
    removeItem: (key: string) => {
      delete store[key]
    },
    clear: () => {
      store = {}
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
    get length() {
      return Object.keys(store).length
    },
  }
})()

Object.defineProperty(global, "localStorage", { value: localStorageMock })

describe("PluginStorageAPI", () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    localStorageMock.clear()
    headless = false
    activatePluginRuntimeAccount("acct_storage_a")
  })

  describe("basic operations", () => {
    it("should set and get a value", async () => {
      const api = createStorageAPI("test-plugin")
      await api.set("key1", "value1")
      expect(await api.get("key1")).toBe("value1")
    })

    it("should return undefined for missing keys", async () => {
      const api = createStorageAPI("test-plugin")
      expect(await api.get("nonexistent")).toBeUndefined()
    })

    it("should support getOrDefault", async () => {
      const api = createStorageAPI("test-plugin")
      expect(await api.getOrDefault("missing", 42)).toBe(42)
      await api.set("exists", 99)
      expect(await api.getOrDefault("exists", 42)).toBe(99)
    })

    it("should handle complex objects", async () => {
      const api = createStorageAPI("test-plugin")
      const obj = { nested: { array: [1, 2, 3] }, flag: true }
      await api.set("complex", obj)
      expect(await api.get("complex")).toEqual(obj)
    })

    it("should remove a key", async () => {
      const api = createStorageAPI("test-plugin")
      await api.set("key1", "value1")
      expect(await api.has("key1")).toBe(true)
      await api.remove("key1")
      expect(await api.has("key1")).toBe(false)
      expect(await api.get("key1")).toBeUndefined()
    })

    it("should check key existence", async () => {
      const api = createStorageAPI("test-plugin")
      expect(await api.has("key1")).toBe(false)
      await api.set("key1", "value1")
      expect(await api.has("key1")).toBe(true)
    })

    it("should list all keys", async () => {
      const api = createStorageAPI("test-plugin")
      await api.set("a", 1)
      await api.set("b", 2)
      await api.set("c", 3)
      const keys = await api.keys()
      expect(keys).toHaveLength(3)
      expect(keys.sort()).toEqual(["a", "b", "c"])
    })

    it("should clear all storage for the plugin", async () => {
      const api = createStorageAPI("test-plugin")
      await api.set("a", 1)
      await api.set("b", 2)
      await api.clear()
      expect(await api.keys()).toHaveLength(0)
      expect(await api.get("a")).toBeUndefined()
    })
  })

  describe("browser storage failures", () => {
    it.each(["get", "getOrDefault", "getSecure"] as const)(
      "rejects temporary failures in %s without losing data",
      async (method) => {
        const api = createStorageAPI("test-plugin")
        const secure = method === "getSecure"
        const error = new Error("read unavailable")
        await (secure ? api.setSecure("history", [1, 2]) : api.set("history", [1, 2]))
        const read = () =>
          method === "getOrDefault" ? api.getOrDefault("history", []) : api[method]("history")
        jest.spyOn(localStorageMock, "getItem").mockImplementationOnce(() => {
          throw error
        })
        await expect(read()).rejects.toBe(error)
        await expect(read()).resolves.toEqual([1, 2])
      }
    )

    it("rejects invalid JSON on both paths instead of fabricating an empty record", async () => {
      const api = createStorageAPI("test-plugin")
      jest.spyOn(localStorageMock, "getItem").mockReturnValueOnce("{").mockReturnValueOnce("{")
      await expect(api.get("history")).rejects.toBeInstanceOf(SyntaxError)
      await expect(api.getSecure("history")).rejects.toBeInstanceOf(SyntaxError)
    })

    it.each([
      new DOMException("Browser storage is full", "QuotaExceededError"),
      new DOMException("Browser storage is blocked", "SecurityError"),
      new Error("Browser write failed"),
    ])("rejects set with the original %s from setItem", async (error) => {
      const api = createStorageAPI("test-plugin")
      await api.set("checkpoint", { cursor: "previous" })
      jest.spyOn(localStorageMock, "setItem").mockImplementationOnce(() => {
        throw error
      })

      await expect(api.set("checkpoint", { cursor: "next" })).rejects.toBe(error)
      expect(await api.get("checkpoint")).toEqual({ cursor: "previous" })
    })

    it("rejects setSecure when the browser refuses the encrypted write", async () => {
      const api = createStorageAPI("test-plugin")
      const error = new DOMException("Browser storage is full", "QuotaExceededError")
      jest.spyOn(localStorageMock, "setItem").mockImplementationOnce(() => {
        throw error
      })

      await expect(api.setSecure("secret", "value")).rejects.toBe(error)
      expect(await api.has("secret")).toBe(false)
    })

    it.each(["remove", "delete"] as const)(
      "rejects %s with the original removeItem failure and retains the value",
      async (method) => {
        const api = createStorageAPI("test-plugin")
        await api.set("checkpoint", "previous")
        const error = new DOMException("Browser storage is blocked", "SecurityError")
        jest.spyOn(localStorageMock, "removeItem").mockImplementationOnce(() => {
          throw error
        })

        await expect(api[method]("checkpoint")).rejects.toBe(error)
        expect(await api.get("checkpoint")).toBe("previous")
      }
    )
  })

  describe("namespace isolation", () => {
    it("R3: purges only the deleted account's payloads", async () => {
      localStorageMock.setItem(
        "cognia:plugin:account-storage:acct_storage_a:purged%3Aplugin:value",
        "1"
      )
      localStorageMock.setItem(
        "cognia:plugin:account-storage:acct_storage_b:purged%3Aplugin:value",
        "2"
      )
      localStorageMock.setItem("cognia:plugin:storage:purged:plugin:value", "3")

      purgePluginAccountData("acct_storage_a")

      expect(
        localStorageMock.getItem(
          "cognia:plugin:account-storage:acct_storage_a:purged%3Aplugin:value"
        )
      ).toBeNull()
      expect(
        localStorageMock.getItem(
          "cognia:plugin:account-storage:acct_storage_b:purged%3Aplugin:value"
        )
      ).toBe("2")
      expect(localStorageMock.getItem("cognia:plugin:storage:purged:plugin:value")).toBe("3")
    })

    it("B01: isolates reads, keys, usage and clear across active LocalProfiles", async () => {
      const api = createStorageAPI("profile-plugin")
      await api.set("private", "profile-a")
      const usage = await api.getUsage()
      clearPluginRuntimeAccount()
      activatePluginRuntimeAccount("acct_storage_b")
      expect(await api.get("private")).toBeUndefined()
      expect(await api.keys()).toEqual([])
      expect(await api.getUsage()).toBe(0)
      expect(getAllPluginStorageUsage()).toEqual({})
      await api.set("other", "profile-b")
      await purgePluginStoredValues("profile-plugin")
      activatePluginRuntimeAccount("acct_storage_a")
      expect(await api.get("private")).toBe("profile-a")
      expect(await api.getUsage()).toBe(usage)
      expect(await api.keys()).toEqual(["private"])
    })

    it("B01: never reads signed-out data into a signed-in profile", async () => {
      const signedOut = "cognia:plugin:storage:signed-out-plugin:value"
      localStorageMock.setItem(signedOut, JSON.stringify("signed-out"))
      const api = createStorageAPI("signed-out-plugin")
      expect(await api.get("value")).toBeUndefined()
      expect(await api.keys()).toEqual([])
      expect(localStorageMock.getItem(signedOut)).toBe(JSON.stringify("signed-out"))
    })

    it("B01: every browser storage operation fails closed without an active account", async () => {
      const api = createStorageAPI("profile-plugin")
      clearPluginRuntimeAccount()
      const operations = [
        () => api.get("key"),
        () => api.getOrDefault("key", 1),
        () => api.set("key", 1),
        () => api.remove("key"),
        () => api.delete("key"),
        () => api.has("key"),
        () => api.keys(),
        () => api.clear(),
        () => api.getUsage(),
        () => api.setSecure("key", 1),
        () => api.getSecure("key"),
        () => api.isEncrypted("key"),
      ]
      for (const operation of operations) {
        await expect(operation()).rejects.toThrow(/account/i)
      }
    })

    it("should isolate storage between plugins", async () => {
      const api1 = createStorageAPI("plugin-a")
      const api2 = createStorageAPI("plugin-b")

      await api1.set("shared-key", "from-a")
      await api2.set("shared-key", "from-b")

      expect(await api1.get("shared-key")).toBe("from-a")
      expect(await api2.get("shared-key")).toBe("from-b")
    })

    it("should not clear other plugin storage", async () => {
      const api1 = createStorageAPI("plugin-a")
      const api2 = createStorageAPI("plugin-b")

      await api1.set("key", "a")
      await api2.set("key", "b")

      await api1.clear()
      expect(await api1.get("key")).toBeUndefined()
      expect(await api2.get("key")).toBe("b")
    })

    it("should list only own keys", async () => {
      const api1 = createStorageAPI("plugin-a")
      const api2 = createStorageAPI("plugin-b")

      await api1.set("k1", 1)
      await api1.set("k2", 2)
      await api2.set("k3", 3)

      expect(await api1.keys()).toHaveLength(2)
      expect(await api2.keys()).toHaveLength(1)
    })
  })

  describe("storage limit", () => {
    it("B23: counts new values and replacements in UTF-16 bytes", async () => {
      const api = createStorageAPI("byte-quota")
      await expect(api.set("oversize", "x".repeat(2_700_000))).rejects.toThrow(/storage limit/i)
      await api.set("large", "x".repeat(2_000_000))
      await expect(api.set("extra", "y".repeat(700_000))).rejects.toThrow(/storage limit/i)
      await api.set("large", "small")
      await api.set("extra", "y".repeat(700_000))
      expect(await api.getUsage()).toBeLessThanOrEqual(5 * 1024 * 1024)
    })

    it("lists the namespace once, not for every write, and still refuses rightly (P03)", async () => {
      const api = createStorageAPI("busy-writer")
      const other = createStorageAPI("neighbour")
      await other.set("noise", 1)
      await api.set("first", "x")
      const listed = jest.spyOn(localStorageMock, "key")
      for (let index = 0; index < 50; index++) await api.set(`key-${index % 10}`, index)
      await api.remove("key-3")
      expect(listed).not.toHaveBeenCalled()
      listed.mockRestore()

      // The running figure is what a fresh listing says, down to the byte.
      const limit = 5 * 1024 * 1024
      const prefix = "cognia:plugin:account-storage:acct_storage_a:busy-writer:"
      const room = (limit - (await api.getUsage())) / 2 - (prefix + "fill").length - 2
      await expect(api.set("fill", "y".repeat(room + 1))).rejects.toThrow(/storage limit/i)
      await api.set("fill", "y".repeat(room))
      expect(await api.getUsage()).toBe(limit)
    })

    it("notices what other windows wrote or removed (P03)", async () => {
      const api = createStorageAPI("shared-writer")
      const key = "cognia:plugin:account-storage:acct_storage_a:shared-writer:elsewhere"
      await api.set("own", "x")
      localStorageMock.setItem(key, "z".repeat(2_600_000))
      window.dispatchEvent(new StorageEvent("storage", { key }))
      await expect(api.set("more", "y".repeat(100_000))).rejects.toThrow(/storage limit/i)
      // Even when no event announced it, room that appeared is found before refusing.
      localStorageMock.removeItem(key)
      await api.set("more", "y".repeat(100_000))
      expect(await api.get("more")).toHaveLength(100_000)
    })

    it("B24: serializes quota checks across API instances of the same namespace", async () => {
      const first = createStorageAPI("concurrent-quota")
      const second = createStorageAPI("concurrent-quota")
      const results = await Promise.allSettled([
        first.set("one", "x".repeat(2 * 1024 * 1024)),
        second.set("two", "y".repeat(2 * 1024 * 1024)),
      ])
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"])
      expect((results[1] as PromiseRejectedResult).reason.message).toMatch(/storage limit/i)
      expect(await first.keys()).toEqual(["one"])
      await first.remove("one")
      await second.set("two", "y".repeat(2 * 1024 * 1024))
    })

    it("should throw when exceeding 5MB limit", async () => {
      const api = createStorageAPI("big-plugin")
      // Create a string that's close to 5MB (each char = 2 bytes in UTF-16)
      // 5MB = 5 * 1024 * 1024 = 5242880 bytes = ~2621440 chars
      const bigValue = "x".repeat(2_600_000)
      await api.set("big", bigValue)

      // A second large value should exceed the limit
      await expect(api.set("big2", bigValue)).rejects.toThrow(/storage limit/i)
    })
  })

  describe("getUsage", () => {
    it("should report approximate usage in bytes", async () => {
      const api = createStorageAPI("usage-plugin")
      expect(await api.getUsage()).toBe(0)

      await api.set("test", "hello")
      const usage = await api.getUsage()
      expect(usage).toBeGreaterThan(0)
    })
  })

  describe("purgePluginStoredValues", () => {
    it("also removes the plugin's ctx.settings, for this account and plugin only (L07)", async () => {
      const account = getActiveAccountId()
      writePluginSettings(account, "doomed", { theme: "blue" })
      writePluginSettings(account, "kept", { theme: "red" })
      writePluginSettings("another-account", "doomed", { theme: "green" })
      await purgePluginStoredValues("doomed")
      expect(readPluginSettings(account, "doomed")).toEqual({})
      expect(readPluginSettings(account, "kept")).toEqual({ theme: "red" })
      expect(readPluginSettings("another-account", "doomed")).toEqual({ theme: "green" })
    })

    it("should remove all storage for a specific plugin", async () => {
      const api = createStorageAPI("doomed")
      await api.set("a", 1)
      await api.set("b", 2)

      await purgePluginStoredValues("doomed")
      expect(await api.keys()).toHaveLength(0)
    })

    it("should not affect other plugins", async () => {
      const api1 = createStorageAPI("safe")
      const api2 = createStorageAPI("doomed")
      await api1.set("key", "safe-value")
      await api2.set("key", "doomed-value")

      await purgePluginStoredValues("doomed")
      expect(await api1.get("key")).toBe("safe-value")
    })
  })

  describe("browser data inventory", () => {
    it("lists only this account's entries and preference footprint without their contents", async () => {
      const api = createStorageAPI("cognia-glance-example")
      await api.set("focus-state", { task: "private goal" })
      await api.setSecure("token", { value: "sensitive" })
      const settingsKey = "cognia-plugin-settings:acct_storage_a:cognia-glance-example"
      localStorage.setItem(settingsKey, '{"theme":"blue"}')
      localStorage.setItem(
        "cognia-plugin-settings:acct_storage_b:cognia-glance-example",
        '{"theme":"red"}'
      )
      localStorage.setItem(
        "cognia-plugin-settings:acct_storage_a:child:cognia-glance-example",
        '{"theme":"yellow"}'
      )
      localStorage.setItem("cognia:plugin:storage:cognia-glance-example:old", "42")
      await createStorageAPI("another").set("x", 42)
      activatePluginRuntimeAccount("acct_storage_b")
      await api.set("other", "personal")
      activatePluginRuntimeAccount("acct_storage_a")
      const [data] = inspectPluginBrowserData("cognia-glance-example")
      expect(data).toEqual({
        pluginId: "cognia-glance-example",
        bytes: await api.getUsage(),
        settingsBytes: 2 * (settingsKey.length + '{"theme":"blue"}'.length),
        entries: expect.arrayContaining([
          { key: "focus-state", bytes: expect.any(Number), encrypted: false },
          { key: "token", bytes: expect.any(Number), encrypted: true },
        ]),
      })
      expect(data.entries).toHaveLength(2)
      expect(
        inspectPluginBrowserData()
          .map((row) => row.pluginId)
          .sort()
      ).toEqual(["another", "cognia-glance-example"])
      expect(pluginSettingsStorageKey("acct_storage_a", "cognia-glance-example")).toBe(settingsKey)
      expect(JSON.stringify(data)).not.toMatch(/private goal|sensitive|theme|blue/)
      clearPluginRuntimeAccount()
      expect(() => inspectPluginBrowserData()).toThrow()
    })
    it("never reads other plugins' values in single-plugin mode", async () => {
      await createStorageAPI("other").set("other", "private")
      await createStorageAPI("chosen").set("state", 43)
      const reader = jest.spyOn(localStorageMock, "getItem")
      expect(inspectPluginBrowserData("chosen")).toHaveLength(1)
      expect(reader.mock.calls.some(([key]) => key.includes(":other:"))).toBe(false)
    })
    it("does not lose quota usage when entry removal failed", async () => {
      const api = createStorageAPI("failed-removal")
      await api.set("state", "x".repeat(2_000_000))
      jest.spyOn(localStorageMock, "removeItem").mockImplementationOnce(() => {
        throw new Error("write failed")
      })
      await expect(api.remove("state")).rejects.toThrow("write failed")
      await expect(api.set("more", "x".repeat(1_000_000))).rejects.toThrow("limit exceeded")
    })
  })

  describe("getAllPluginStorageUsage", () => {
    it("should return usage per plugin", async () => {
      const api1 = createStorageAPI("plugin-x")
      const api2 = createStorageAPI("plugin-y")
      await api1.set("data", "some-data")
      await api2.set("data", "other-data")

      const usage = getAllPluginStorageUsage()
      expect(usage["plugin-x"]).toBeGreaterThan(0)
      expect(usage["plugin-y"]).toBeGreaterThan(0)
    })

    it("still accounts for encoded legacy ids without treating them as preference owners", async () => {
      const api = createStorageAPI("old:alias")
      await api.set("a", true)
      expect(getAllPluginStorageUsage()["old:alias"]).toBe(await api.getUsage())
    })

    it("should return empty object when no plugins have storage", () => {
      const usage = getAllPluginStorageUsage()
      expect(Object.keys(usage)).toHaveLength(0)
    })
  })

  describe("secure storage (encryption)", () => {
    it("should setSecure and getSecure a value", async () => {
      const api = createStorageAPI("secure-plugin")
      await api.setSecure("secret", { token: "abc123" })

      const result = await api.getSecure<{ token: string }>("secret")
      expect(result).toEqual({ token: "abc123" })
    })

    it("should return undefined for missing secure keys", async () => {
      const api = createStorageAPI("secure-plugin")
      const result = await api.getSecure("nonexistent")
      expect(result).toBeUndefined()
    })

    it("should encrypt the stored value", async () => {
      const api = createStorageAPI("secure-plugin")
      await api.setSecure("secret", "my-password")

      // The raw stored value should be encrypted (prefixed)
      const raw = await api.get<string>("secret")
      expect(typeof raw).toBe("string")
      expect(raw).toMatch(/^__encrypted:/)
      expect(raw).not.toContain("my-password")
    })

    it("should isolate encrypted data between plugins", async () => {
      const api1 = createStorageAPI("plugin-secure-a")
      const api2 = createStorageAPI("plugin-secure-b")

      await api1.setSecure("key", "secret-a")
      await api2.setSecure("key", "secret-b")

      expect(await api1.getSecure("key")).toBe("secret-a")
      expect(await api2.getSecure("key")).toBe("secret-b")
    })

    it("should handle complex objects", async () => {
      const api = createStorageAPI("secure-plugin")
      const data = { items: [1, 2], nested: { deep: true } }
      await api.setSecure("complex", data)
      expect(await api.getSecure("complex")).toEqual(data)
    })

    it("rejects an occupied plaintext key without exposing or overwriting its value", async () => {
      const api = createStorageAPI("secure-plugin")
      await api.set("plain", "not-encrypted")
      await expect(api.getSecure("plain")).rejects.toThrow(/encrypted/)
      expect(await api.get("plain")).toBe("not-encrypted")
      await api.set("legacy", null)
      await expect(api.getSecure("legacy")).rejects.toThrow(/encrypted/)
    })
  })

  describe("isEncrypted", () => {
    it("should return true for encrypted values", async () => {
      const api = createStorageAPI("enc-check")
      await api.setSecure("encrypted-key", "secret")
      expect(await api.isEncrypted("encrypted-key")).toBe(true)
    })

    it("should return false for plain values", async () => {
      const api = createStorageAPI("enc-check")
      await api.set("plain-key", "not-secret")
      expect(await api.isEncrypted("plain-key")).toBe(false)
    })

    it("should return false for missing keys", async () => {
      const api = createStorageAPI("enc-check")
      expect(await api.isEncrypted("nonexistent")).toBe(false)
    })
  })
})

describe("Headless durable plugin storage", () => {
  beforeEach(async () => {
    headless = true
    localStorageMock.clear()
    __resetDbForTesting()
    await Promise.all([getDb().plugins.clear(), getDb().pluginStorage.clear()])
    for (const id of ["owner", "other"])
      await upsertPlugin({
        id,
        name: id,
        version: "1",
        type: "frontend",
        source: "builtin",
        path: id,
        manifest: { id },
      })
  })

  it("restores values through the existing CLI table snapshot after losing all Storage shims", async () => {
    const api = createStorageAPI("owner")
    await api.set("published:v1:installation:repo:26", {
      headSha: "a".repeat(40),
      parentNumber: 25,
    })
    await api.setSecure("encrypted", { sensitive: "fixture" })
    const db = getDb()
    // Dexie's `Table` overloads don't satisfy `DbTableLike`'s `unknown[]` params —
    // production makes the same runtime-honest cast in `resolveSourcesFactory`.
    const sources: SnapshotSource[] = [
      {
        name: "CogniaDB",
        db: { verno: db.verno, tables: [db.plugins, db.pluginStorage] } as unknown as DbLike,
      },
    ]
    const snapshot = JSON.parse(JSON.stringify(await serializeSources(sources)))
    await Promise.all([db.plugins.clear(), db.pluginStorage.clear()])
    localStorageMock.clear()
    await restoreMultiSnapshot(sources, snapshot)
    await upsertPlugin({
      id: "owner",
      name: "Updated",
      version: "2",
      type: "frontend",
      source: "builtin",
      path: "owner",
      manifest: { id: "owner" },
    })
    const restored = createStorageAPI("owner")
    expect(await restored.get("published:v1:installation:repo:26")).toEqual({
      headSha: "a".repeat(40),
      parentNumber: 25,
    })
    expect(await restored.getSecure("encrypted")).toEqual({ sensitive: "fixture" })
    expect(await restored.isEncrypted("encrypted")).toBe(true)
    expect(JSON.stringify(await db.pluginStorage.toArray())).not.toContain("fixture")
    expect(await createStorageAPI("other").keys()).toEqual([])
  })

  it("keeps values through an uninstall that keeps data, and purges them when asked (A01)", async () => {
    const reinstall = () =>
      upsertPlugin({
        id: "owner",
        name: "owner",
        version: "1",
        type: "frontend",
        source: "local",
        path: "owner",
        manifest: { id: "owner" },
      })
    await createStorageAPI("owner").set("cursor", 100)
    await createStorageAPI("other").set("cursor", 7)
    await deletePlugin("owner")
    await expect(createStorageAPI("owner").get("cursor")).rejects.toThrow("not installed")
    await reinstall()
    expect(await createStorageAPI("owner").get("cursor")).toBe(100)

    await deletePlugin("owner")
    await purgePluginStoredValues("owner")
    await reinstall()
    expect(await createStorageAPI("owner").keys()).toEqual([])
    expect(await createStorageAPI("other").get("cursor")).toBe(7)
  })

  it("takes over values an older build kept on the plugin row, also without a read before uninstall", async () => {
    const plugins = getDb().plugins
    await plugins.update("owner", { storage: { cursor: "100" } })
    await plugins.update("other", { storage: { cursor: "7" } })
    expect(await createStorageAPI("owner").get("cursor")).toBe(100)
    expect(await plugins.get("owner")).not.toHaveProperty("storage")
    await deletePlugin("other")
    expect(await getDb().pluginStorage.get(["other", "cursor"])).toMatchObject({ value: "7" })
  })

  it("writes one key without touching the plugin row or its other values (P07)", async () => {
    const api = createStorageAPI("owner")
    await api.set("large", "x".repeat(100_000))
    const db = getDb()
    const written: unknown[] = []
    const onCreate = (key: unknown) => void written.push(key)
    const onUpdate = (_: unknown, key: unknown) => void written.push(key)
    for (const table of [db.plugins, db.pluginStorage]) {
      table.hook("creating", onCreate)
      table.hook("updating", onUpdate as never)
    }
    await api.set("cursor", 1)
    await api.set("cursor", 2)
    for (const table of [db.plugins, db.pluginStorage]) {
      table.hook("creating").unsubscribe(onCreate)
      table.hook("updating").unsubscribe(onUpdate as never)
    }
    expect(written).toEqual([
      ["owner", "cursor"],
      ["owner", "cursor"],
    ])
  })

  it("never reads browser localStorage and keeps namespaces apart", async () => {
    localStorageMock.setItem("cognia:plugin:storage:owner:browser", "7")
    localStorageMock.setItem("unrelated-credential", "never copied")
    const api = createStorageAPI("owner")
    expect(await api.get("browser")).toBeUndefined()
    await api.set("value", 9)
    await api.delete("value")
    expect(await api.has("value")).toBe(false)
    expect(await api.getOrDefault("value", 42)).toBe(42)
    await api.set("__proto__", { safe: true })
    expect(await api.keys()).toEqual(["__proto__"])
    expect(await api.getUsage()).toBeGreaterThan(0)
    await api.clear()
    expect(await createStorageAPI("owner").keys()).toEqual([])
    expect(JSON.stringify(await getDb().pluginStorage.toArray())).not.toContain("never copied")
    await createStorageAPI("other").set("value", 9)
    expect(await createStorageAPI("owner").get("value")).toBeUndefined()
  })

  it("serializes quota and concurrent writes without losing unrelated keys", async () => {
    const api = createStorageAPI("owner")
    await Promise.all([api.set("one", 1), api.set("two", 2)])
    expect((await api.keys()).sort()).toEqual(["one", "two"])
    const result = await Promise.allSettled([
      api.set("large1", "x".repeat(1_400_000)),
      api.set("large2", "y".repeat(1_400_000)),
    ])
    expect(result.filter((item) => item.status === "fulfilled")).toHaveLength(1)
    expect(result.filter((item) => item.status === "rejected")).toHaveLength(1)
    await api.set("large1", "small")
    expect(await api.getUsage()).toBeLessThan(5 * 1024 * 1024)
  })

  it("propagates missing-owner and persistence failures instead of reporting a successful sync", async () => {
    const missing = createStorageAPI("missing")
    await expect(missing.get("key")).rejects.toThrow("not installed")
    await expect(missing.set("key", 1)).rejects.toThrow("not installed")
    const api = createStorageAPI("owner")
    await expect(api.set("undefined", undefined)).rejects.toThrow("JSON value")
    await getDb().pluginStorage.put({
      pluginId: "owner",
      key: "broken",
      value: "not json",
      bytes: 1,
    })
    await expect(api.get("broken")).rejects.toThrow()
  })
})
