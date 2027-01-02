/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"

const mockRpc = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/browser/local-client", () => ({
  localBrowser: { rpc: (...args: unknown[]) => mockRpc(...args) },
}))

import { useLocalViewport } from "./use-local-viewport"

const canvas = { requestViewport: jest.fn(), applyViewport: jest.fn() }
const onError = jest.fn()
const size = { width: 420, height: 700 }

beforeEach(() => {
  jest.clearAllMocks()
  size.width = 420
})

function mount(over: Partial<Parameters<typeof useLocalViewport>[0]> = {}) {
  const element = document.createElement("div")
  Object.defineProperty(element, "clientWidth", { get: () => size.width })
  Object.defineProperty(element, "clientHeight", { get: () => size.height })
  return renderHook(() =>
    useLocalViewport({
      viewportRef: { current: element },
      canvas,
      sessionId: "s1",
      pageId: "p1",
      enabled: true,
      fitToWidth: false,
      onError,
      ...over,
    })
  )
}

it("sizes the page to its box, and stops when the box goes away", async () => {
  const { unmount } = mount()
  await waitFor(() =>
    expect(mockRpc).toHaveBeenCalledWith(
      "browser.emulate",
      expect.objectContaining({
        sessionId: "s1",
        pageId: "p1",
        viewport: expect.objectContaining({ width: 420, height: 700, fitToWidth: false }),
      })
    )
  )
  unmount()
  mockRpc.mockClear()
  size.width = 620
  window.dispatchEvent(new Event("resize"))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(mockRpc).not.toHaveBeenCalled()
})

it.each([
  ["the page cannot answer", { enabled: false }],
  ["there is no page yet", { pageId: null }],
  ["there is no session yet", { sessionId: null }],
])("measures nothing while %s", async (_why, over) => {
  mount(over)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(mockRpc).not.toHaveBeenCalled()
})
