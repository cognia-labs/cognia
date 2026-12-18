const setPluginConfig = jest.fn(async (_id: string, _config: Record<string, unknown>) => undefined)
const getPlugin = jest.fn(async (_id: string): Promise<unknown> => undefined)
const storeSetPluginConfig = jest.fn()
const managerNotify = jest.fn(async (_id: string, _config: Record<string, unknown>) => undefined)
const warn = jest.fn()
const storePlugins: Record<string, { manifest: unknown; config?: Record<string, unknown> }> = {}

jest.mock("@/lib/db/plugins", () => ({
  setPluginConfig: (id: string, config: Record<string, unknown>) => setPluginConfig(id, config),
  getPlugin: (id: string) => getPlugin(id),
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({ plugins: storePlugins, setPluginConfig: storeSetPluginConfig }),
  },
}))
jest.mock("./manager", () => ({
  getPluginManager: () => ({ notifyPluginConfigChanged: managerNotify }),
}))
jest.mock("./logger", () => ({
  loggers: { manager: { warn: (...args: unknown[]) => warn(...args) } },
}))
jest.mock("./plugin-user-overrides", () => ({
  loadPluginUserOverrides: jest.fn(async () => ({})),
  getCachedPluginUserOverrides: jest.fn(() => ({})),
}))
jest.mock("@/lib/platform/detect", () => ({
  isTauri: jest.fn(() => true),
  isCliHost: jest.fn(() => false),
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct" }))

import { isTauri } from "@/lib/platform/detect"

import { applyPluginConfig, preparePluginConfig, writePluginConfig } from "./apply-plugin-config"
import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  resolvePluginRuntimeConfig,
  type PluginConfigSecretBackend,
} from "./config-references"
import { loadPluginUserOverrides } from "./plugin-user-overrides"

const isTauriMock = isTauri as jest.Mock

const manifest = {
  id: "p",
  configSchema: {
    type: "object",
    properties: { apiKey: { type: "string", secret: true }, region: { type: "string" } },
  },
}

function memoryKeychain(): PluginConfigSecretBackend & { entries: Map<string, string> } {
  const entries = new Map<string, string>()
  const key = (ref: { pluginId: string; field: string }) => `${ref.pluginId}/${ref.field}`
  return {
    entries,
    read: jest.fn(async (ref) => entries.get(key(ref)) ?? null),
    write: jest.fn(async (ref, value) => void entries.set(key(ref), value)),
    remove: jest.fn(async (ref) => void entries.delete(key(ref))),
  }
}

describe("applyPluginConfig", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    __resetPluginConfigReferencesForTesting()
    for (const id of Object.keys(storePlugins)) delete storePlugins[id]
    isTauriMock.mockReturnValue(false)
  })

  it("writes the row, updates the runtime store and notifies the manager", async () => {
    await applyPluginConfig("p", { a: 1 })
    expect(setPluginConfig).toHaveBeenCalledWith("p", { a: 1 })
    expect(storeSetPluginConfig).toHaveBeenCalledWith("p", { a: 1 })
    expect(managerNotify).toHaveBeenCalledWith("p", { a: 1 })
  })

  it("uses an injected notifier", async () => {
    const notifyPluginConfigChanged = jest.fn(async () => undefined)
    await applyPluginConfig("p", { b: 2 }, { notifyPluginConfigChanged })
    expect(notifyPluginConfigChanged).toHaveBeenCalledWith("p", { b: 2 })
    expect(managerNotify).not.toHaveBeenCalled()
  })

  it("fails when the row cannot be written, and only logs a failed notification", async () => {
    setPluginConfig.mockRejectedValueOnce(new Error("quota"))
    await expect(applyPluginConfig("p", {})).rejects.toThrow("quota")
    expect(managerNotify).not.toHaveBeenCalled()

    managerNotify.mockRejectedValueOnce(new Error("python host down"))
    await expect(applyPluginConfig("p", {})).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith("[plugin:p] config change notification failed", {
      error: "python host down",
    })
  })

  it("keeps a secret in the saved config where there is no keychain", async () => {
    storePlugins.p = { manifest }
    await expect(writePluginConfig("p", { apiKey: "sk-1", region: "eu" })).resolves.toEqual({
      apiKey: "sk-1",
      region: "eu",
    })
  })

  it("moves a secret to the keychain on the desktop and saves only the stand-in", async () => {
    isTauriMock.mockReturnValue(true)
    const keychain = memoryKeychain()
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    storePlugins.p = { manifest }
    const stored = await writePluginConfig("p", { apiKey: "sk-1", region: "eu" })
    expect(stored).toEqual({ apiKey: "$KEYCHAIN", region: "eu" })
    expect(setPluginConfig).toHaveBeenCalledWith("p", stored)
    expect(storeSetPluginConfig).toHaveBeenCalledWith("p", stored)
    expect(managerNotify).toHaveBeenCalledWith("p", stored)
    expect(keychain.entries.get("p/apiKey")).toBe("sk-1")
    expect(resolvePluginRuntimeConfig("p", manifest, stored)).toEqual({
      apiKey: "sk-1",
      region: "eu",
    })
  })

  it("saves nothing when the keychain refuses the secret", async () => {
    isTauriMock.mockReturnValue(true)
    const keychain = memoryKeychain()
    ;(keychain.write as jest.Mock).mockRejectedValueOnce(new Error("locked"))
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    getPlugin.mockResolvedValueOnce({ manifest })
    await expect(writePluginConfig("p", { apiKey: "sk-1" })).rejects.toMatchObject({
      code: "secret-store-unavailable",
    })
    expect(setPluginConfig).not.toHaveBeenCalled()
  })

  it("serializes writes for one plugin", async () => {
    const order: string[] = []
    let release: () => void = () => undefined
    setPluginConfig.mockImplementationOnce(async (_id, config) => {
      order.push(`start:${JSON.stringify(config)}`)
      await new Promise<void>((resolve) => (release = resolve))
      order.push("end:first")
    })
    setPluginConfig.mockImplementationOnce(async (_id, config) => {
      order.push(`start:${JSON.stringify(config)}`)
    })
    const first = applyPluginConfig("p", { n: 1 })
    const second = applyPluginConfig("p", { n: 2 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    release()
    await Promise.all([first, second])
    expect(order).toEqual(['start:{"n":1}', "end:first", 'start:{"n":2}'])
  })
})

describe("preparePluginConfig", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    __resetPluginConfigReferencesForTesting()
    for (const id of Object.keys(storePlugins)) delete storePlugins[id]
    isTauriMock.mockReturnValue(true)
  })

  it("migrates a plaintext secret into the keychain and rewrites both copies", async () => {
    const keychain = memoryKeychain()
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    storePlugins.p = { manifest, config: { apiKey: "sk-old", region: "us" } }
    getPlugin.mockResolvedValue({ manifest, config: { apiKey: "sk-old", region: "us" } })

    const stored = await preparePluginConfig("p")

    expect(loadPluginUserOverrides).toHaveBeenCalledWith("p")
    expect(stored).toEqual({ apiKey: "$KEYCHAIN", region: "us" })
    expect(setPluginConfig).toHaveBeenCalledWith("p", stored)
    expect(storeSetPluginConfig).toHaveBeenCalledWith("p", stored)
    expect(keychain.entries.get("p/apiKey")).toBe("sk-old")
    expect(resolvePluginRuntimeConfig("p", manifest, stored).apiKey).toBe("sk-old")
  })

  it("only primes the cache when nothing needs migrating", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/apiKey", "sk-kept")
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    getPlugin.mockResolvedValue({ manifest, config: { apiKey: "$KEYCHAIN" } })

    const stored = await preparePluginConfig("p", manifest)

    expect(setPluginConfig).not.toHaveBeenCalled()
    expect(resolvePluginRuntimeConfig("p", manifest, stored)).toEqual({ apiKey: "sk-kept" })
  })
})
