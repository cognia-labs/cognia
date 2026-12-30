import "fake-indexeddb/auto"
import { StrictMode } from "react"
import { act, render } from "@testing-library/react"
import { loggers } from "@cognia/logging"
import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
} from "@/lib/db/schema"

const initializeMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/ai/providers/models-dev-sync", () => ({
  initializeProviderCatalog: (...a: unknown[]) => initializeMock(...a),
}))

import { ModelsDevCatalogInitializer } from "./models-dev-catalog-initializer"

beforeEach(() => {
  initializeMock.mockClear()
})

afterEach(() => {
  clearAccountDatabaseSelection()
  jest.restoreAllMocks()
})

describe("ModelsDevCatalogInitializer", () => {
  it("kicks off a stale-refresh once on mount and renders nothing", () => {
    const { container, rerender } = render(<ModelsDevCatalogInitializer />)
    expect(container).toBeEmptyDOMElement()
    expect(initializeMock).toHaveBeenCalledTimes(1)
    rerender(<ModelsDevCatalogInitializer />)
    expect(initializeMock).toHaveBeenCalledTimes(1)
  })

  it("hands boot to each new database once, including a return to the first target", async () => {
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => undefined)
    let rejectStale!: (error: Error) => void
    initializeMock.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        rejectStale = reject
      })
    )
    activateAccountDatabase("catalog-app", "first")
    const { unmount } = render(
      <StrictMode>
        <ModelsDevCatalogInitializer />
      </StrictMode>
    )
    expect(initializeMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      activateAccountDatabase("catalog-app", "second")
      rejectStale(new DatabaseScopeChangedError("first", "second"))
    })
    expect(initializeMock).toHaveBeenCalledTimes(2)
    act(() => activateAccountDatabase("catalog-app", "first"))
    expect(initializeMock).toHaveBeenCalledTimes(3)
    expect(warn).not.toHaveBeenCalled()
    unmount()
    activateAccountDatabase("catalog-app", "last")
    expect(initializeMock).toHaveBeenCalledTimes(3)
  })

  it("reports a real boot failure while leaving the UI usable", async () => {
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => undefined)
    const error = new Error("catalog read failed")
    initializeMock.mockRejectedValueOnce(error)
    await act(async () => {
      render(<ModelsDevCatalogInitializer />)
    })
    expect(warn).toHaveBeenCalledWith("Provider catalog initialization failed", { error })
  })
})
