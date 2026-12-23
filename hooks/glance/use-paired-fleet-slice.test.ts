/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { usePairedFleetSlice } from "./use-paired-fleet-slice"

let mockHost: { paired: boolean; supported: boolean | null }
let mockHidden = false
jest.mock("./use-glance-host", () => ({ useGlanceHost: () => mockHost }))
jest.mock("@/hooks/use-document-hidden", () => ({ useDocumentHidden: () => mockHidden }))

const mockRelease = jest.fn()
const mockHold = jest.fn((_demand: unknown) => mockRelease)
let mockState: unknown
const mockListeners = new Set<() => void>()
jest.mock("@/lib/glance/remote/phone-store", () => ({
  glancePhoneStore: {
    hold: (demand: unknown) => mockHold(demand),
    subscribe: (listener: () => void) => {
      mockListeners.add(listener)
      return () => mockListeners.delete(listener)
    },
    getState: () => mockState,
  },
}))
const setState = (next: unknown) =>
  act(() => {
    mockState = next
    for (const listener of mockListeners) listener()
  })
const slice = { total: 1, rows: [], counts: {} }

beforeEach(() => {
  jest.clearAllMocks()
  mockHost = { paired: true, supported: true }
  mockHidden = false
  mockState = { status: "idle", snapshot: null }
})

it("asks the computer for its tasks only, and lets go when the page leaves", () => {
  const { result, unmount } = renderHook(() => usePairedFleetSlice())
  expect(mockHold).toHaveBeenCalledTimes(1)
  expect(mockHold).toHaveBeenCalledWith(
    expect.objectContaining({ modules: ["fleet"], catalog: false, scope: "all" })
  )
  expect(result.current).toEqual({ slice: null, pending: true, stale: false })

  setState({ status: "live", snapshot: { fleet: slice } })
  expect(result.current).toEqual({ slice, pending: false, stale: false })

  unmount()
  expect(mockRelease).toHaveBeenCalledTimes(1)
})

it("holds nothing while the app is in the background", () => {
  mockHidden = true
  const { rerender } = renderHook(() => usePairedFleetSlice())
  expect(mockHold).not.toHaveBeenCalled()
  mockHidden = false
  rerender()
  expect(mockHold).toHaveBeenCalledTimes(1)
  mockHidden = true
  rerender()
  expect(mockRelease).toHaveBeenCalledTimes(1)
})

it("keeps the last reading of a computer that stopped answering, and says so", () => {
  const { result } = renderHook(() => usePairedFleetSlice())
  setState({ status: "offline", snapshot: { fleet: slice } })
  expect(result.current).toEqual({ slice, pending: false, stale: true })
})

it("does not wait for a computer that never answers this", () => {
  const { result } = renderHook(() => usePairedFleetSlice())
  setState({ status: "unsupported", snapshot: null })
  expect(result.current.pending).toBe(false)
})

it.each([
  [{ paired: false, supported: false }, false],
  [{ paired: true, supported: false }, false],
  [{ paired: true, supported: null }, true],
])("holds nothing for %j", (host, pending) => {
  mockHost = host
  mockState = { status: "live", snapshot: { fleet: slice } }
  const { result } = renderHook(() => usePairedFleetSlice())
  expect(mockHold).not.toHaveBeenCalled()
  expect(result.current).toEqual({ slice: null, pending, stale: false })
})
