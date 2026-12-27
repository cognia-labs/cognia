import { act, renderHook } from "@testing-library/react"
import {
  primeOpenRouterCatalogCache,
  __resetOpenRouterCatalogCacheForTesting,
} from "@cognia/provider-core/providers/openrouter-catalog-sync"

import { useManagedModels } from "./use-managed-models"

afterEach(() => act(() => __resetOpenRouterCatalogCacheForTesting()))

it("shows a catalog that was synced while the page is open", () => {
  const { result } = renderHook(() => useManagedModels("openrouter", undefined))
  const has = (id: string) => result.current.models.some((model) => model.id === id)
  expect(has("vendor/fresh")).toBe(false)
  act(() =>
    primeOpenRouterCatalogCache({
      id: "singleton",
      models: [{ id: "vendor/fresh" }],
      fetchedAt: 1,
      source: "remote",
    })
  )
  expect(has("vendor/fresh")).toBe(true)
  expect(result.current.source).toEqual({ kind: "provider-public", checkedAt: 1 })
})
