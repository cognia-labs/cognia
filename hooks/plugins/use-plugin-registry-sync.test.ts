/**
 * @jest-environment jsdom
 */

const listPluginsMock = jest.fn()
const patchProjectionMock = jest.fn()
const checkForUpdatesMock = jest.fn()
const checkForUpdatesDetailedMock = jest.fn()
const toastSuccess = jest.fn()
const toastError = jest.fn()

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))
jest.mock("@/lib/db/plugins", () => ({
  listPlugins: () => listPluginsMock(),
  patchPluginManifestProjection: (id: string, version: string, patch: unknown) =>
    patchProjectionMock(id, version, patch),
}))
jest.mock("@/lib/plugin/lifecycle/updater", () => ({
  getPluginUpdater: () => ({
    checkForUpdates: (ids?: string[]) => checkForUpdatesMock(ids),
    checkForUpdatesDetailed: (...args: unknown[]) => checkForUpdatesDetailedMock(...args),
  }),
}))

import { act, renderHook } from "@testing-library/react"

import { usePluginRegistrySync } from "./use-plugin-registry-sync"

const row = (over: Record<string, unknown>) => ({
  id: "a",
  version: "1.0.0",
  type: "frontend",
  manifest: {},
  ...over,
})

beforeEach(() => {
  listPluginsMock.mockReset().mockResolvedValue([])
  patchProjectionMock.mockReset().mockResolvedValue(true)
  checkForUpdatesMock.mockReset().mockResolvedValue([])
  checkForUpdatesDetailedMock.mockReset().mockImplementation(async (ids?: string[]) => ({
    updates: await checkForUpdatesMock(ids),
    checkedIds: new Set(ids ?? []),
    failedIds: new Set<string>(),
  }))
  toastSuccess.mockReset()
  toastError.mockReset()
})

describe("usePluginRegistrySync", () => {
  it("refreshes the catalog before asking the canonical updater about updates", async () => {
    const order: string[] = []
    listPluginsMock.mockResolvedValue([row({ id: "a" })])
    const refresh = jest.fn(async () => {
      order.push("refresh")
    })
    checkForUpdatesMock.mockImplementation(async () => {
      order.push("check")
      return []
    })
    const { result } = renderHook(() => usePluginRegistrySync(refresh))
    await act(async () => {
      await result.current.sync()
    })
    expect(order).toEqual(["refresh", "check"])
  })

  it("stamps updateAvailable via version-guarded projection only on changed rows (M03)", async () => {
    listPluginsMock.mockResolvedValue([
      row({ id: "stale", version: "1.0.0", manifest: { permissions: ["old"] } }),
      row({ id: "already", version: "1.0.0", manifest: { updateAvailable: true } }),
      row({ id: "fresh", version: "2.0.0", manifest: {} }),
    ])
    checkForUpdatesMock.mockResolvedValue([
      { pluginId: "stale", latestVersion: "2.0.0" },
      { pluginId: "already", latestVersion: "2.0.0" },
    ])
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => {})))
    await act(async () => {
      await result.current.sync()
    })
    expect(patchProjectionMock).toHaveBeenCalledTimes(1)
    // Only projection fields + expectedVersion are passed — never the stale full manifest.
    expect(patchProjectionMock).toHaveBeenCalledWith("stale", "1.0.0", {
      updateAvailable: true,
    })
  })

  it("delegates both Cognia plugins and Open VSX extensions to canonical PluginUpdater (M03)", async () => {
    listPluginsMock.mockResolvedValue([
      row({ id: "cognia.one", version: "1.0.0" }),
      row({ id: "esbenp.prettier-vscode", version: "10.0.0", type: "vscode-extension" }),
    ])
    checkForUpdatesMock.mockResolvedValue([
      { pluginId: "esbenp.prettier-vscode", latestVersion: "11.0.0" },
    ])
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => {})))
    await act(async () => {
      await result.current.sync()
    })
    expect(checkForUpdatesMock).toHaveBeenCalledWith(["cognia.one", "esbenp.prettier-vscode"])
    expect(patchProjectionMock).toHaveBeenCalledWith("esbenp.prettier-vscode", "10.0.0", {
      updateAvailable: true,
    })
    expect(toastSuccess).toHaveBeenCalledWith('syncDone:{"count":1}')
  })

  it("preserves updateAvailable when an upstream check fails offline while clearing confirmed up-to-date rows (M03)", async () => {
    listPluginsMock.mockResolvedValue([
      row({ id: "offline.plugin", version: "1.0.0", manifest: { updateAvailable: true } }),
      row({ id: "local.plugin", version: "1.0.0", manifest: { updateAvailable: true } }),
    ])
    checkForUpdatesDetailedMock.mockResolvedValue({
      updates: [],
      checkedIds: new Set(["local.plugin"]),
      failedIds: new Set(["offline.plugin"]),
    })
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => {})))
    await act(async () => {
      await result.current.sync()
    })
    // Local/non-registry plugin had its stale badge cleared; offline plugin kept its badge.
    expect(patchProjectionMock).toHaveBeenCalledTimes(1)
    expect(patchProjectionMock).toHaveBeenCalledWith("local.plugin", "1.0.0", {
      updateAvailable: false,
    })
  })

  it("preserves updateAvailable for unchecked/mobile-mirrored rows absent from local runtime store (M03)", async () => {
    listPluginsMock.mockResolvedValue([
      row({ id: "mirrored.plugin", version: "1.0.0", manifest: { updateAvailable: true } }),
    ])
    checkForUpdatesDetailedMock.mockResolvedValue({
      updates: [],
      checkedIds: new Set<string>(),
      failedIds: new Set<string>(),
    })
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => {})))
    await act(async () => {
      await result.current.sync()
    })
    expect(patchProjectionMock).not.toHaveBeenCalled()
  })

  it("reports a failure as a toast rather than an unhandled rejection", async () => {
    const refresh = jest.fn(async () => {
      throw new Error("registry down")
    })
    const { result } = renderHook(() => usePluginRegistrySync(refresh))
    await act(async () => {
      await expect(result.current.sync()).resolves.toBeUndefined()
    })
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("registry down"))
    expect(result.current.syncing).toBe(false)
  })
})
