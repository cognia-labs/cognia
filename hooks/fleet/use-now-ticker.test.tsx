/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { useNowTicker } from "./use-now-ticker"
import { nowTickerStore } from "@/lib/fleet/now-ticker-store"

describe("useNowTicker", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    nowTickerStore.resetForTests()
    jest.setSystemTime(1_000)
  })
  afterEach(() => {
    nowTickerStore.resetForTests()
    jest.useRealTimers()
  })

  it("returns the seeded time and advances every second", () => {
    const { result } = renderHook(() => useNowTicker())
    expect(result.current).toBe(1_000)
    // advanceTimersByTime moves both the interval and Date.now() forward.
    act(() => {
      jest.advanceTimersByTime(1_000)
    })
    expect(result.current).toBe(2_000)
  })

  it("tears down the shared interval when the last consumer unmounts", () => {
    const { unmount } = renderHook(() => useNowTicker())
    expect(jest.getTimerCount()).toBe(1)
    unmount()
    expect(jest.getTimerCount()).toBe(0)
  })
})

it("subscribes scheduler views at minute boundaries without a per-second subscription", () => {
  jest.useFakeTimers()
  jest.setSystemTime(57_500)
  const render = jest.fn()
  const first = renderHook(() => {
    render()
    return useNowTicker("minute")
  })
  const second = renderHook(() => useNowTicker("minute"))
  try {
    expect(first.result.current).toBe(0)
    render.mockClear()
    act(() => {
      jest.advanceTimersByTime(2000)
    })
    expect(render).not.toHaveBeenCalled()
    act(() => {
      jest.advanceTimersByTime(500)
    })
    expect(first.result.current).toBe(60_000)
    expect(second.result.current).toBe(60_000)
    expect(jest.getTimerCount()).toBe(1)
  } finally {
    first.unmount()
    second.unmount()
    jest.useRealTimers()
  }
})
