/** @jest-environment jsdom */
import { createStorageAPI, pluginSettingsStorageKey } from "../api/storage-api"
import { clearPluginTables } from "../dexie/bridge"
import {
  activatePluginRuntimeAccount,
  blockPluginRuntimeAccount,
} from "../security/account-runtime-gate"
import { installPluginRecordReader } from "../registries/plugin-liveness"
import { isMirroredPluginClient } from "../core/mirrored-client"
import { capturePluginDataScope, resetPluginData } from "./plugin-data-reset"

let account = "acct-a"
let epoch = 0
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ name: account }),
  captureDatabaseScope: () => {
    const initial = epoch
    return { databaseEpoch: initial, isActive: () => initial === epoch }
  },
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => account }))
jest.mock("../core/mirrored-client", () => ({ isMirroredPluginClient: jest.fn(() => false) }))
jest.mock("../dexie/bridge", () => ({ clearPluginTables: jest.fn(async () => []) }))
const pluginId = "cognia-glance-example"
const key = "focus-state"
const entry = { kind: "entry", key } as const
const preferences = { kind: "preferences" } as const
const registered = { kind: "registered" } as const
function activate(id: string) {
  account = id
  epoch++
  activatePluginRuntimeAccount(id)
}
beforeEach(() => {
  localStorage.clear()
  jest.clearAllMocks()
  jest.mocked(isMirroredPluginClient).mockReturnValue(false)
  installPluginRecordReader(() => ({ status: "disabled", source: "builtin" }))
  activate("acct-a")
})

afterEach(() => installPluginRecordReader(() => undefined))

it("keeps preferences after disabling, then resets one account, plugin and storage type at a time", async () => {
  const api = createStorageAPI(pluginId)
  const other = createStorageAPI("other")
  for (const id of ["acct-b", "acct-a"]) {
    activate(id)
    await api.set(key, id)
    await api.set("theme", "green")
    await other.set(key, id)
    localStorage.setItem(pluginSettingsStorageKey(id, pluginId), id)
  }
  const scope = capturePluginDataScope()
  expect(scope.accountId).toBe("acct-a")
  await resetPluginData(scope, pluginId, entry)
  expect(await api.get(key)).toBeUndefined()
  expect(await api.get("theme")).toBe("green")
  expect(await other.get(key)).toBe("acct-a")
  expect(localStorage.getItem(pluginSettingsStorageKey("acct-a", pluginId))).toBe("acct-a")
  await api.set(key, "a fresh timer")
  await resetPluginData(scope, pluginId, preferences)
  expect(await api.get(key)).toBe("a fresh timer")
  expect(localStorage.getItem(pluginSettingsStorageKey("acct-a", pluginId))).toBeNull()
  expect(clearPluginTables).not.toHaveBeenCalled()
  activate("acct-b")
  expect(await api.get(key)).toBe("acct-b")
  expect(localStorage.getItem(pluginSettingsStorageKey("acct-b", pluginId))).toBe("acct-b")
})

it.each([entry, preferences, registered])(
  "refuses stale, relocked and mirrored scopes before deleting $kind",
  async (target) => {
    const api = createStorageAPI(pluginId)
    await api.set(key, "A")
    const scope = capturePluginDataScope()
    activate("acct-b")
    await api.set(key, "B")
    localStorage.setItem(pluginSettingsStorageKey("acct-b", pluginId), "B")
    await expect(resetPluginData(scope, pluginId, target)).rejects.toMatchObject({
      code: "scopeChanged",
    })
    expect(await api.get(key)).toBe("B")
    expect(localStorage.getItem(pluginSettingsStorageKey("acct-b", pluginId))).toBe("B")
    activate("acct-a")
    await expect(resetPluginData(scope, pluginId, target)).rejects.toMatchObject({
      code: "scopeChanged",
    })
    const targetScope = capturePluginDataScope()
    epoch++
    await expect(resetPluginData(targetScope, pluginId, target)).rejects.toMatchObject({
      code: "scopeChanged",
    })
    const unlock = capturePluginDataScope()
    blockPluginRuntimeAccount()
    await expect(resetPluginData(unlock, pluginId, target)).rejects.toMatchObject({
      code: "scopeChanged",
    })
    activatePluginRuntimeAccount("acct-a")
    await expect(resetPluginData(unlock, pluginId, target)).rejects.toMatchObject({
      code: "scopeChanged",
    })
    jest.mocked(isMirroredPluginClient).mockReturnValue(true)
    await expect(resetPluginData(capturePluginDataScope(), pluginId, target)).rejects.toMatchObject(
      { code: "mirroredBlocked" }
    )
    expect(clearPluginTables).not.toHaveBeenCalled()
    expect(await api.get(key)).toBe("A")
  }
)

it("uses the confirmed scope during asynchronous registered-data cleanup", async () => {
  const api = createStorageAPI(pluginId)
  await api.set(key, 12)
  const scope = capturePluginDataScope()
  jest.mocked(clearPluginTables).mockImplementationOnce(async (source) => {
    expect(typeof source).toBe("function")
    activate("acct-b")
    if (typeof source === "function") source()
    return []
  })
  await expect(resetPluginData(scope, pluginId, registered)).rejects.toMatchObject({
    code: "scopeChanged",
  })
  activate("acct-a")
  expect(await api.get(key)).toBe(12)
})

it("protects cached runtime state if the plugin was enabled after confirmation", async () => {
  const api = createStorageAPI(pluginId)
  await api.set(key, 12)
  const scope = capturePluginDataScope()
  installPluginRecordReader(() => ({ status: "enabled", source: "builtin" }))
  await expect(resetPluginData(scope, pluginId, entry)).rejects.toMatchObject({
    code: "disableFirst",
  })
  expect(await api.get(key)).toBe(12)
})

it("serializes a reset with a queued write and rejects the delete if its account changes", async () => {
  const api = createStorageAPI(pluginId)
  const scope = capturePluginDataScope()
  const write = api.set(key, 12)
  const reset = resetPluginData(scope, pluginId, entry)
  await Promise.all([write, reset])
  expect(await api.has(key)).toBe(false)
  await api.set(key, 13)
  const interrupted = resetPluginData(scope, pluginId, entry)
  activate("acct-b")
  await expect(interrupted).rejects.toMatchObject({ code: "scopeChanged" })
  activate("acct-a")
  expect(await api.get(key)).toBe(13)
})
