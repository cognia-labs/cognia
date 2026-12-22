/**
 * @jest-environment jsdom
 */

const listPluginsMock = jest.fn()
const patchProjectionMock = jest.fn()
const checkForUpdatesMock = jest.fn()
const checkForUpdatesDetailedMock = jest.fn()
const toastSuccess = jest.fn()
const toastError = jest.fn()
const toastWarning = jest.fn()
const getPluginMock = jest.fn()

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))
jest.mock("sonner", () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    error: (m: string) => toastError(m),
    warning: (...args: unknown[]) => toastWarning(...args),
  },
}))
jest.mock("@/lib/db/plugins", () => ({
  listPlugins: () => listPluginsMock(),
  patchPluginManifestProjection: (id: string, version: string, patch: unknown) =>
    patchProjectionMock(id, version, patch),
}))
jest.mock("./use-plugin-marketplace", () => ({
  loadPluginMarketplaceClient: async () => ({ getPlugin: (id: string) => getPluginMock(id) }),
}))
jest.mock("./refresh-plugin-catalogs", () => ({ refreshPluginCatalogs: jest.fn() }))
jest.mock("@/lib/plugin/lifecycle/updater", () => ({
  getPluginUpdater: () => ({
    checkForUpdates: (ids?: string[]) => checkForUpdatesMock(ids),
    checkForUpdatesDetailed: (...args: unknown[]) => checkForUpdatesDetailedMock(...args),
  }),
}))

import { act, renderHook } from "@testing-library/react"

import { refreshPluginCatalogs, type CatalogRefreshReport } from "./refresh-plugin-catalogs"
import { usePluginRegistrySync } from "./use-plugin-registry-sync"

const ALL_OK: CatalogRefreshReport = {
  outcomes: [{ ok: true }, { repoRef: "acme/store", ok: true }],
  registryEntries: [],
}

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
  toastWarning.mockReset()
  getPluginMock.mockReset().mockResolvedValue(null)
})

describe("usePluginRegistrySync", () => {
  it("refreshes the catalog before asking the canonical updater about updates", async () => {
    const order: string[] = []
    listPluginsMock.mockResolvedValue([row({ id: "a" })])
    const refresh = jest.fn(async () => {
      order.push("refresh")
      return ALL_OK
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
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => ALL_OK)))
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
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => ALL_OK)))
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
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => ALL_OK)))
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
    const { result } = renderHook(() => usePluginRegistrySync(jest.fn(async () => ALL_OK)))
    await act(async () => {
      await result.current.sync()
    })
    expect(patchProjectionMock).not.toHaveBeenCalled()
  })

  describe("what the result says", () => {
    const report = (over: Partial<Record<"checkedIds" | "failedIds" | "uncheckableIds", string[]>>) =>
      checkForUpdatesDetailedMock.mockResolvedValue({
        updates: [],
        checkedIds: new Set(over.checkedIds),
        failedIds: new Set(over.failedIds),
        uncheckableIds: new Set(over.uncheckableIds),
      })
    const run = async (refresh: CatalogRefreshReport) => {
      const { result } = renderHook(() => usePluginRegistrySync(async () => refresh))
      await act(() => result.current.sync())
    }
    const REGISTRY_DOWN = { ok: false as const, message: "HTTP 503" }

    it("counts the plugins nobody checked instead of claiming a full sync", async () => {
      listPluginsMock.mockResolvedValue([
        row({ id: "ok" }),
        row({ id: "down", manifest: { updateAvailable: true } }),
      ])
      report({ checkedIds: ["ok"], failedIds: ["down"] })
      await run(ALL_OK)
      expect(toastSuccess).not.toHaveBeenCalled()
      expect(toastWarning).toHaveBeenCalledWith('syncPartial:{"count":0}', {
        description: 'syncUncheckedPlugins:{"count":1}',
      })
      // The unchecked plugin keeps its badge.
      expect(patchProjectionMock).not.toHaveBeenCalled()
    })

    it("names the one catalog that failed", async () => {
      await run({
        outcomes: [{ ok: true }, { repoRef: "acme/store", ok: false, message: "GitHub API 403" }],
        registryEntries: [],
      })
      expect(toastWarning).toHaveBeenCalledWith('syncPartial:{"count":0}', {
        description: 'syncFailedCatalogs:{"names":"acme/store"}',
      })
      expect(toastSuccess).not.toHaveBeenCalled()
    })

    it("is a failure when no catalog and no plugin lookup answered", async () => {
      listPluginsMock.mockResolvedValue([row({ id: "down" }), row({ id: "local" })])
      // A local plugin counts as checked although nobody was asked about it.
      report({ checkedIds: ["local"], failedIds: ["down"], uncheckableIds: ["local"] })
      await run({
        outcomes: [REGISTRY_DOWN, { repoRef: "acme/store", ok: false, message: "GitHub API 403" }],
        registryEntries: [],
      })
      expect(toastError).toHaveBeenCalledWith('syncFailed:{"message":"HTTP 503"}')
      expect(toastSuccess).not.toHaveBeenCalled()
      expect(toastWarning).not.toHaveBeenCalled()
    })

    it("is only partial when another upstream still answered", async () => {
      listPluginsMock.mockResolvedValue([row({ id: "a.vscode", type: "vscode-extension" })])
      report({ checkedIds: ["a.vscode"] })
      await run({ outcomes: [REGISTRY_DOWN], registryEntries: [] })
      expect(toastError).not.toHaveBeenCalled()
      expect(toastWarning).toHaveBeenCalledWith('syncPartial:{"count":0}', {
        description: 'syncFailedCatalogs:{"names":"registry"}',
      })
    })

    it("reads the numbers of a plugin past the registry's first page by its id", async () => {
      listPluginsMock.mockResolvedValue([
        row({ id: "first" }),
        row({ id: "later" }),
        row({ id: "down" }),
        row({ id: "local" }),
      ])
      report({
        checkedIds: ["first", "later", "local"],
        failedIds: ["down"],
        uncheckableIds: ["local"],
      })
      getPluginMock.mockResolvedValue({ id: "later", rating: 4, downloads: 7 })
      await run({
        outcomes: [{ ok: true }],
        registryEntries: [
          { id: "first", name: "First", version: "1.0.0", type: "plugin", rating: 5 },
        ],
      })
      expect(getPluginMock.mock.calls).toEqual([["later"]])
      expect(patchProjectionMock.mock.calls).toEqual([
        ["first", "1.0.0", { updateAvailable: false, rating: 5 }],
        ["later", "1.0.0", { updateAvailable: false, rating: 4, downloads: 7 }],
      ])
    })

    it("refreshes the shared catalogs when the surface names no other refresh", async () => {
      ;(refreshPluginCatalogs as jest.Mock).mockResolvedValue(ALL_OK)
      const { result } = renderHook(() => usePluginRegistrySync())
      await act(() => result.current.sync())
      expect(refreshPluginCatalogs).toHaveBeenCalledTimes(1)
      expect(toastSuccess).toHaveBeenCalledWith('syncDone:{"count":0}')
    })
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
