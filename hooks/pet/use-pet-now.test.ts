/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { usePetNow } from "./use-pet-now"

const T0 = Date.parse("2026-12-04T12:00:00.000Z")
const DAY = 86_400_000

describe("usePetNow", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(T0)
  })
  afterEach(() => jest.useRealTimers())

  it("holds still with no edge ahead", () => {
    const { result } = renderHook(() => usePetNow([T0 - 1, Number.NaN]))
    expect(result.current).toBe(T0)
    expect(jest.getTimerCount()).toBe(0)
  })

  it("moves past the next edge once, without ticking in between", () => {
    const edge = T0 + 60_000
    const { result } = renderHook(() => usePetNow([edge, T0 + DAY]))
    act(() => {
      jest.advanceTimersByTime(59_000)
    })
    expect(result.current).toBe(T0)
    act(() => {
      jest.advanceTimersByTime(2_000)
    })
    expect(result.current).toBeGreaterThan(edge)
    // Armed for the following edge only.
    expect(jest.getTimerCount()).toBe(1)
  })

  it("re-arms in steps a timeout can hold for an edge weeks away", () => {
    const edge = T0 + 30 * DAY
    const { result } = renderHook(() => usePetNow([edge]))
    act(() => {
      jest.advanceTimersByTime(25 * DAY)
    })
    expect(result.current).toBeLessThan(edge)
    act(() => {
      jest.advanceTimersByTime(5 * DAY + 1_000)
    })
    expect(result.current).toBeGreaterThan(edge)
  })

  it("catches up to an edge that is already behind the real clock", () => {
    let edges: number[] = []
    const { result, rerender } = renderHook(() => usePetNow(edges))
    jest.setSystemTime(T0 + 10_000)
    edges = [T0 + 5_000]
    rerender()
    act(() => {
      jest.advanceTimersByTime(100)
    })
    expect(result.current).toBe(T0 + 10_050)
  })
})
