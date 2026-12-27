import {
  bumpProviderCatalogRevision,
  getProviderCatalogRevision,
  subscribeProviderCatalog,
} from "./catalog-revision"
import {
  __resetModelsDevCatalogCacheForTesting,
  primeModelsDevCatalogCache,
} from "./models-dev-sync"
import {
  __resetOpenRouterCatalogCacheForTesting,
  primeOpenRouterCatalogCache,
} from "./openrouter-catalog-sync"
import {
  __resetProviderRegistryForTesting,
  registerProviderDefinition,
  unregisterProvider,
  type ProviderDefinition,
} from "./provider-loader"

const definition: ProviderDefinition = {
  id: "demo:api",
  name: "Demo",
  type: "cloud",
  protocol: "openai",
  apiKeyRequired: true,
  baseURLRequired: false,
  defaultModel: "m",
  defaultEnabled: false,
  category: "specialized",
  models: [],
}

afterEach(() => {
  __resetProviderRegistryForTesting()
  __resetOpenRouterCatalogCacheForTesting()
  __resetModelsDevCatalogCacheForTesting()
})

it("notifies followers until they stop", () => {
  const listener = jest.fn()
  const stop = subscribeProviderCatalog(listener)
  const before = getProviderCatalogRevision()
  bumpProviderCatalogRevision()
  expect(getProviderCatalogRevision()).toBe(before + 1)
  stop()
  bumpProviderCatalogRevision()
  expect(listener).toHaveBeenCalledTimes(1)
})

describe("every catalog a synchronous reader uses moves the same revision", () => {
  const moves = (change: () => void): boolean => {
    const before = getProviderCatalogRevision()
    change()
    return getProviderCatalogRevision() !== before
  }

  it("the OpenRouter live list, once per new row", () => {
    const row = { id: "singleton", fetchedAt: 1, source: "remote", models: [{ id: "a" }] } as const
    const same = { ...row, models: [...row.models] }
    expect(moves(() => primeOpenRouterCatalogCache(same))).toBe(true)
    expect(moves(() => primeOpenRouterCatalogCache(same))).toBe(false)
  })

  it("the models.dev catalog, once per new row", () => {
    const row = { id: "singleton", fetchedAt: 1, source: "remote", providers: {} } as never
    expect(moves(() => primeModelsDevCatalogCache(row))).toBe(true)
    expect(moves(() => primeModelsDevCatalogCache(row))).toBe(false)
  })

  it("plugin providers, on register and unregister", () => {
    expect(moves(() => registerProviderDefinition(definition, "plugin"))).toBe(true)
    expect(moves(() => unregisterProvider(definition.id))).toBe(true)
    expect(moves(() => unregisterProvider(definition.id))).toBe(false)
  })
})
