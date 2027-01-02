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

import {
  __resetStartupContentForTesting,
  holdStartupContent,
  markStartupShellReady,
} from "@/lib/boot/startup-content"

import { ModelsDevCatalogInitializer } from "./models-dev-catalog-initializer"

/** Lets the wait for the first screen and the idle moment after it pass. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))

beforeEach(() => {
  initializeMock.mockClear()
  __resetStartupContentForTesting()
  markStartupShellReady()
})

afterEach(() => {
  clearAccountDatabaseSelection()
  jest.restoreAllMocks()
})

describe("ModelsDevCatalogInitializer", () => {
  it("kicks off a stale-refresh once on mount and renders nothing", async () => {
    const { container, rerender } = render(<ModelsDevCatalogInitializer />)
    await settle()
    expect(container).toBeEmptyDOMElement()
    expect(initializeMock).toHaveBeenCalledTimes(1)
    rerender(<ModelsDevCatalogInitializer />)
    await settle()
    expect(initializeMock).toHaveBeenCalledTimes(1)
  })

  it("reads the catalog after the conversation the page was opened for", async () => {
    const shown = holdStartupContent()
    render(<ModelsDevCatalogInitializer />)
    await settle()
    expect(initializeMock).not.toHaveBeenCalled()
    shown()
    await settle()
    expect(initializeMock).toHaveBeenCalledTimes(1)
  })

  it("leaves a database that closed while it waited to the next run", async () => {
    const shown = holdStartupContent()
    activateAccountDatabase("catalog-app", "first")
    render(<ModelsDevCatalogInitializer />)
    act(() => activateAccountDatabase("catalog-app", "second"))
    shown()
    await settle()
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
    await settle()
    expect(initializeMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      activateAccountDatabase("catalog-app", "second")
      rejectStale(new DatabaseScopeChangedError("first", "second"))
    })
    await settle()
    expect(initializeMock).toHaveBeenCalledTimes(2)
    act(() => activateAccountDatabase("catalog-app", "first"))
    await settle()
    expect(initializeMock).toHaveBeenCalledTimes(3)
    expect(warn).not.toHaveBeenCalled()
    unmount()
    activateAccountDatabase("catalog-app", "last")
    await settle()
    expect(initializeMock).toHaveBeenCalledTimes(3)
  })

  it("reports a real boot failure while leaving the UI usable", async () => {
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => undefined)
    const error = new Error("catalog read failed")
    initializeMock.mockRejectedValueOnce(error)
    await act(async () => {
      render(<ModelsDevCatalogInitializer />)
    })
    await settle()
    expect(warn).toHaveBeenCalledWith("Provider catalog initialization failed", { error })
  })
})
