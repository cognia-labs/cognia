/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"
import { resetSharedNowForTests, useSharedNow } from "./use-shared-now"

describe("useSharedNow", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-06-01T12:00:00.000Z"))
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    resetSharedNowForTests()
  })

  afterEach(() => {
    resetSharedNowForTests()
    jest.useRealTimers()
  })

  it("shares a single interval across multiple subscribers of the same cadence", () => {
    const spy = jest.spyOn(globalThis, "setInterval")
    const first = renderHook(() => useSharedNow(30_000, true))
    const second = renderHook(() => useSharedNow(30_000, true))

    expect(spy).toHaveBeenCalledTimes(1)
    const start = first.result.current
    expect(second.result.current).toBe(start)

    act(() => {
      jest.advanceTimersByTime(30_000)
    })

    expect(first.result.current).toBe(start + 30_000)
    expect(second.result.current).toBe(start + 30_000)

    first.unmount()
    // Second subscriber still receives ticks after the first unmounts.
    act(() => {
      jest.advanceTimersByTime(30_000)
    })
    expect(second.result.current).toBe(start + 60_000)

    second.unmount()
    expect(jest.getTimerCount()).toBe(0)
    spy.mockRestore()
  })

  it("starts zero timers when disabled", () => {
    const spy = jest.spyOn(globalThis, "setInterval")
    const { result, unmount } = renderHook(() => useSharedNow(1000, false))
    const initial = result.current

    act(() => {
      jest.advanceTimersByTime(10_000)
    })

    expect(spy).not.toHaveBeenCalled()
    expect(result.current).toBe(initial)
    unmount()
    spy.mockRestore()
  })

  it("pauses ticks while hidden and snaps immediately when visible again", () => {
    const { result, unmount } = renderHook(() => useSharedNow(1000, true))
    const start = result.current

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    })
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(jest.getTimerCount()).toBe(0)

    act(() => {
      jest.advanceTimersByTime(5000)
    })
    // No re-render happened while hidden.
    expect(result.current).toBe(start)

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(result.current).toBe(start + 5000)
    expect(jest.getTimerCount()).toBe(1)

    unmount()
    expect(jest.getTimerCount()).toBe(0)
  })
})
