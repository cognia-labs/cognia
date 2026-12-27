jest.mock("@cognia/provider-core/providers/models-dev-catalog-db", () => ({
  setModelsDevCatalogDb: jest.fn(),
  setModelsDevSnapshotLoader: jest.fn(),
}))
jest.mock("@cognia/provider-core/providers/models-dev-sync", () => ({
  setProviderCatalogRepository: jest.fn(),
  ensureUnifiedProviderCatalog: jest.fn(),
  refreshModelsDevCatalogIfStale: jest.fn(),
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
import { initializeProviderCatalog } from "./models-dev-sync"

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

it("hydrates and publishes the catalog before the stale refresh", async () => {
  await initializeProviderCatalog()

  expect(mockSetProviderCatalogRepository).toHaveBeenCalledWith(providerCatalogRepository)
  expect(mockHydrate).toHaveBeenCalledTimes(1)
  expect(mockEnsureUnifiedProviderCatalog).toHaveBeenCalledTimes(1)
  expect(mockRefreshModelsDevCatalogIfStale).toHaveBeenCalledTimes(1)
  expect(mockHydrate.mock.invocationCallOrder[0]).toBeLessThan(
    mockRefreshModelsDevCatalogIfStale.mock.invocationCallOrder[0]
  )
})
