import { act, renderHook } from "@testing-library/react"
import { usePetDnd } from "./use-pet-dnd"

beforeEach(() => {
  jest.useFakeTimers()
  jest.setSystemTime(1_000_000)
})
afterEach(() => jest.useRealTimers())

describe("usePetDnd", () => {
  it("is off without an end", () => {
    const { result } = renderHook(() => usePetDnd(null))
    expect(result.current).toEqual({ active: false, until: null })
  })

  it("is on until its end, then turns itself off", () => {
    const { result } = renderHook(() => usePetDnd(1_060_000))
    expect(result.current).toEqual({ active: true, until: 1_060_000 })
    act(() => {
      jest.advanceTimersByTime(60_100)
    })
    expect(result.current).toEqual({ active: false, until: null })
  })

  it("treats an end in the past as off", () => {
    const { result } = renderHook(() => usePetDnd(999_000))
    expect(result.current.active).toBe(false)
  })
})
