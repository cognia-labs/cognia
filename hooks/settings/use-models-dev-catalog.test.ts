import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { renderHook, act, waitFor } from "@testing-library/react"

const syncMock = jest.fn()
const primeMock = jest.fn()
const cachedMock = jest.fn()
jest.mock("@/lib/ai/providers/models-dev-sync", () => ({
  syncModelsDevCatalog: (...a: unknown[]) => syncMock(...a),
  primeModelsDevCatalogCache: (...a: unknown[]) => primeMock(...a),
  getCachedModelsDevCatalog: () => cachedMock(),
}))

import { useModelsDevCatalog } from "./use-models-dev-catalog"
import { saveModelsDevCatalog } from "@/lib/db/models-dev-catalog"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import type { NormalizedModelsDevCatalog } from "@cognia/provider-core/providers/models-dev"

const providers: NormalizedModelsDevCatalog = {
  anthropic: {
    modelsDevId: "anthropic",
    name: "Anthropic",
    models: [
      { id: "m1", name: "M1" },
      { id: "m2", name: "M2" },
    ],
  },
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  syncMock.mockReset()
  primeMock.mockReset()
  cachedMock.mockReset().mockReturnValue(null)
})

describe("useModelsDevCatalog", () => {
  it("retries an interrupted first read without waiting for another catalog write", async () => {
    await saveModelsDevCatalog({ providers, fetchedAt: 1200, source: "remote" })
    const closed = Object.assign(new Error("plugin upgrade"), { name: "DatabaseClosedError" })
    const read = jest.spyOn(getDb().modelsDevCatalog, "get").mockRejectedValueOnce(closed)
    try {
      const { result } = renderHook(() => useModelsDevCatalog())
      await waitFor(() => expect(result.current.row?.fetchedAt).toBe(1200))
      expect(result.current.isLoading).toBe(false)
      expect(read).toHaveBeenCalledTimes(2)
      expect(primeMock).toHaveBeenCalledTimes(1)
    } finally {
      read.mockRestore()
    }
  })

  it("does not display or prime a delayed read from the previous target", async () => {
    await saveModelsDevCatalog({ providers, fetchedAt: 1000, source: "remote" })
    let release!: () => void
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    const table = getDb().modelsDevCatalog
    const oldRow = table.get("singleton").then(async (row) => {
      await paused
      return row
    })
    const read = jest.spyOn(table, "get").mockReturnValueOnce(oldRow)
    const { result, unmount } = renderHook(() => useModelsDevCatalog())
    await waitFor(() => expect(read).toHaveBeenCalled())
    act(() => activateAccountDatabase("catalog-views", "paired"))
    try {
      await saveModelsDevCatalog({ providers, fetchedAt: 2000, source: "bundled" })
      await act(async () => {
        release()
        await oldRow
      })
      await waitFor(() => expect(result.current.row?.fetchedAt).toBe(2000))
      expect(primeMock).not.toHaveBeenCalledWith(expect.objectContaining({ fetchedAt: 1000 }))
    } finally {
      unmount()
      read.mockRestore()
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  it("drops the old row and follows a new target with the same fetch time", async () => {
    await saveModelsDevCatalog({ providers, fetchedAt: 1000, source: "remote" })
    const { result, unmount } = renderHook(() => useModelsDevCatalog())
    await waitFor(() => expect(result.current.row?.source).toBe("remote"))
    try {
      act(() => activateAccountDatabase("catalog-views", "paired"))
      expect(result.current.row).toBeUndefined()
      expect(result.current.isLoading).toBe(true)
      await saveModelsDevCatalog({ providers, fetchedAt: 1000, source: "bundled" })
      await waitFor(() => expect(result.current.row?.source).toBe("bundled"))
      expect(primeMock).toHaveBeenLastCalledWith(expect.objectContaining({ source: "bundled" }))

      act(() => clearAccountDatabaseSelection())
      expect(result.current.row).toBeUndefined()
      await waitFor(() => expect(result.current.row?.source).toBe("remote"))
      expect(primeMock).toHaveBeenLastCalledWith(expect.objectContaining({ source: "remote" }))
    } finally {
      unmount()
      activateAccountDatabase("catalog-views", "paired")
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  it("does not transfer a pending refresh or its error to a new target", async () => {
    let reject!: (reason: Error) => void
    syncMock.mockReturnValueOnce(
      new Promise<void>((_, fail) => {
        reject = fail
      })
    )
    const { result, unmount } = renderHook(() => useModelsDevCatalog())
    let refresh!: Promise<void>
    act(() => {
      refresh = result.current.sync()
    })
    expect(result.current.isSyncing).toBe(true)
    act(() => activateAccountDatabase("catalog-views", "paired"))
    try {
      const syncingOnArrival = result.current.isSyncing
      await act(async () => {
        reject(new Error("old refresh failed"))
        await refresh
      })
      expect(syncingOnArrival).toBe(false)
      expect(result.current.error).toBeNull()
    } finally {
      unmount()
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  it("reactively reads the cached row and derives counts", async () => {
    await saveModelsDevCatalog({ providers, fetchedAt: 1000, source: "remote" })
    const { result } = renderHook(() => useModelsDevCatalog())
    await waitFor(() => expect(result.current.row).toBeDefined())
    expect(result.current.providerCount).toBe(1)
    expect(result.current.modelCount).toBe(2)
  })

  it("follows a sync from another window", async () => {
    await saveModelsDevCatalog({ providers, fetchedAt: 1000, source: "remote" })
    renderHook(() => useModelsDevCatalog())
    await waitFor(() =>
      expect(primeMock).toHaveBeenCalledWith(expect.objectContaining({ fetchedAt: 1000 }))
    )
    expect(primeMock).toHaveBeenCalledTimes(1)
  })

  it("never replaces a loaded catalog while its own query is pending or unchanged", async () => {
    cachedMock.mockReturnValue({ fetchedAt: 1000 })
    await saveModelsDevCatalog({ providers, fetchedAt: 1000, source: "remote" })
    const { result } = renderHook(() => useModelsDevCatalog())
    await waitFor(() => expect(result.current.row).toBeDefined())
    expect(primeMock).not.toHaveBeenCalled()
  })

  it("sync() delegates to syncModelsDevCatalog", async () => {
    syncMock.mockResolvedValue({})
    const { result } = renderHook(() => useModelsDevCatalog())
    await act(async () => {
      await result.current.sync()
    })
    expect(syncMock).toHaveBeenCalledTimes(1)
    expect(result.current.error).toBeNull()
  })

  it("captures sync errors into state", async () => {
    syncMock.mockRejectedValue(new Error("network down"))
    const { result } = renderHook(() => useModelsDevCatalog())
    await act(async () => {
      await result.current.sync()
    })
    expect(result.current.error).toBe("network down")
  })

  // `row === undefined` conflated "still reading Dexie" with "no cached
  // catalog". Callers that render model metadata need the difference, or they
  // paint a bare list and grow chips into it once the row lands.
  it("reports isLoading until the Dexie read settles, then false with no row", async () => {
    const { result } = renderHook(() => useModelsDevCatalog())
    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.row).toBeUndefined()
    expect(result.current.providerCount).toBe(0)
  })

  it("reports isLoading false once a cached row resolves", async () => {
    await saveModelsDevCatalog({ providers, fetchedAt: 1000, source: "remote" })
    const { result } = renderHook(() => useModelsDevCatalog())
    await waitFor(() => expect(result.current.row).toBeDefined())
    expect(result.current.isLoading).toBe(false)
  })
})
