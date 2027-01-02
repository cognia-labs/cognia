jest.mock("@cognia/provider-core/providers/models-dev-catalog-db", () => ({
  setModelsDevCatalogDb: jest.fn(),
  setModelsDevSnapshotLoader: jest.fn(),
}))
jest.mock("@cognia/provider-core/providers/models-dev-sync", () => ({
  setProviderCatalogRepository: jest.fn(),
  ensureUnifiedProviderCatalog: jest.fn(),
  refreshModelsDevCatalogIfStale: jest.fn(),
  syncModelsDevCatalog: jest.fn(),
  ensureModelsDevCatalog: jest.fn(),
  primeModelsDevCatalogCache: jest.fn(),
}))
jest.mock("@/lib/db/models-dev-catalog", () => ({
  getModelsDevCatalog: jest.fn(),
  saveModelsDevCatalog: jest.fn(),
  isModelsDevCatalogStale: jest.fn(),
}))
jest.mock("@/lib/db/provider-catalog", () => ({
  providerCatalogRepository: { hydrate: jest.fn() },
}))
jest.mock("./models-dev-shard-loader", () => ({
  loadBundledModelsDevShards: jest.fn(),
}))

import {
  ensureUnifiedProviderCatalog,
  refreshModelsDevCatalogIfStale,
  setProviderCatalogRepository,
} from "@cognia/provider-core/providers/models-dev-sync"
import { providerCatalogRepository } from "@/lib/db/provider-catalog"
import {
  activateAccountDatabase,
  activeDatabaseEpoch,
  clearAccountDatabaseSelection,
} from "@/lib/db/schema"
import {
  ensureModelsDevCatalog,
  ensureProviderCatalogLoaded,
  initializeProviderCatalog,
  refreshModelsDevCatalogIfStale as refreshHostCatalog,
  syncModelsDevCatalog,
} from "./models-dev-sync"

const mockSetProviderCatalogRepository = jest.mocked(setProviderCatalogRepository)
const mockEnsureUnifiedProviderCatalog = jest.mocked(ensureUnifiedProviderCatalog)
const mockRefreshModelsDevCatalogIfStale = jest.mocked(refreshModelsDevCatalogIfStale)
const mockHydrate = jest.mocked(providerCatalogRepository.hydrate)

beforeEach(() => {
  for (const mock of [
    mockSetProviderCatalogRepository,
    mockEnsureUnifiedProviderCatalog,
    mockRefreshModelsDevCatalogIfStale,
    mockHydrate,
  ]) {
    mock.mockClear()
  }
})

it("reads the bundled shards once per catalog boot, including a second target", async () => {
  const { loadBundledModelsDevShards } = await import("./models-dev-shard-loader")
  const load = jest.mocked(loadBundledModelsDevShards)
  const first = { first: { models: {} } }
  const second = { second: { models: {} } }
  load.mockClear().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const snapshots: unknown[] = []
  for (const target of ["cold-catalog", "another-catalog"]) {
    activateAccountDatabase(target)
    try {
      mockEnsureUnifiedProviderCatalog.mockImplementationOnce(async (_, bundled = load) => {
        snapshots.push(await bundled())
      })
      mockRefreshModelsDevCatalogIfStale.mockImplementationOnce(
        async (_age, _now, bundled = load) => {
          snapshots.push(await bundled())
        }
      )
      await initializeProviderCatalog()
    } finally {
      clearAccountDatabaseSelection()
    }
  }
  expect(load).toHaveBeenCalledTimes(2)
  expect(snapshots).toEqual([first, first, second, second])
})

it("hydrates and publishes the catalog before the stale refresh", async () => {
  await initializeProviderCatalog()

  expect(mockSetProviderCatalogRepository).toHaveBeenCalledWith(
    providerCatalogRepository,
    expect.objectContaining({ databaseEpoch: activeDatabaseEpoch() })
  )
  expect(mockHydrate).toHaveBeenCalledTimes(1)
  expect(mockEnsureUnifiedProviderCatalog).toHaveBeenCalledTimes(1)
  expect(mockRefreshModelsDevCatalogIfStale).toHaveBeenCalledTimes(1)
  expect(mockHydrate.mock.invocationCallOrder[0]).toBeLessThan(
    mockRefreshModelsDevCatalogIfStale.mock.invocationCallOrder[0]
  )
})

it("stops initialization before seeding when hydration outlives its target", async () => {
  activateAccountDatabase("catalog-before")
  const boot = initializeProviderCatalog()
  activateAccountDatabase("catalog-hydration")
  try {
    await expect(boot).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
    expect(mockEnsureUnifiedProviderCatalog).not.toHaveBeenCalled()
    expect(mockRefreshModelsDevCatalogIfStale).not.toHaveBeenCalled()
  } finally {
    clearAccountDatabaseSelection()
  }
})

it("loads once for start-up and a plugin that asks first, and again after a failure", async () => {
  activateAccountDatabase("catalog-shared")
  try {
    mockHydrate.mockRejectedValueOnce(new Error("read failed"))
    await expect(ensureProviderCatalogLoaded()).rejects.toThrow("read failed")
    await Promise.all([ensureProviderCatalogLoaded(), initializeProviderCatalog()])
    await ensureProviderCatalogLoaded()
    expect(mockHydrate).toHaveBeenCalledTimes(2)
    expect(mockEnsureUnifiedProviderCatalog).toHaveBeenCalledTimes(1)
    expect(mockRefreshModelsDevCatalogIfStale).toHaveBeenCalledTimes(1)
  } finally {
    clearAccountDatabaseSelection()
  }
})

it("binds a manual refresh before deferred boot and reuses its scope for that activation", async () => {
  activateAccountDatabase("catalog-manual", "first")
  try {
    await syncModelsDevCatalog()
    expect(mockSetProviderCatalogRepository).toHaveBeenCalledTimes(1)
    const first = mockSetProviderCatalogRepository.mock.calls[0][1]!
    expect(first.isActive()).toBe(true)
    await initializeProviderCatalog()
    await syncModelsDevCatalog()
    expect(mockSetProviderCatalogRepository).toHaveBeenCalledTimes(1)

    activateAccountDatabase("catalog-manual", "second")
    await ensureModelsDevCatalog()
    expect(first.isActive()).toBe(false)
    expect(mockSetProviderCatalogRepository).toHaveBeenCalledTimes(2)
    expect(mockSetProviderCatalogRepository.mock.calls[1][1]?.isActive()).toBe(true)

    activateAccountDatabase("catalog-manual", "first")
    await refreshHostCatalog()
    expect(mockSetProviderCatalogRepository).toHaveBeenCalledTimes(3)
    expect(mockSetProviderCatalogRepository.mock.calls[2][1]).not.toBe(first)
  } finally {
    clearAccountDatabaseSelection()
  }
})
