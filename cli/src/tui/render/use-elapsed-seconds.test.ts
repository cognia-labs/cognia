/** @jest-environment jsdom */
import type React from "react"
import { jsx } from "react/jsx-runtime"
import { RenderPrefsProvider } from "./context"
import { RENDER_DEFAULTS } from "../../config/schema"
import { renderHook, act } from "@testing-library/react"

import { animationClock } from "./animation-clock"
import { useElapsedSeconds } from "./use-elapsed-seconds"

describe("useElapsedSeconds", () => {
  it("does not schedule elapsed updates for screen readers", () => {
    jest.useFakeTimers()
    try {
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        jsx(RenderPrefsProvider, { prefs: RENDER_DEFAULTS, screenReader: true, children })
      const { result, unmount } = renderHook(() => useElapsedSeconds(true), { wrapper })
      expect(jest.getTimerCount()).toBe(0)
      act(() => jest.advanceTimersByTime(5000))
      expect(result.current).toBe(0)
      unmount()
    } finally {
      jest.useRealTimers()
    }
  })
  it("returns 0 when inactive", () => {
    const { result } = renderHook(() => useElapsedSeconds(false))
    expect(result.current).toBe(0)
  })

  it("ticks once a second while active", () => {
    jest.useFakeTimers()
    try {
      const { result } = renderHook(() => useElapsedSeconds(true))
      expect(result.current).toBe(0)
      act(() => {
        jest.advanceTimersByTime(3000)
      })
      expect(result.current).toBe(3)
    } finally {
      jest.useRealTimers()
    }
  })

  it("resets to 0 once it goes inactive", () => {
    jest.useFakeTimers()
    try {
      const { result, rerender } = renderHook(({ on }) => useElapsedSeconds(on), {
        initialProps: { on: true },
      })
      act(() => {
        jest.advanceTimersByTime(2000)
      })
      expect(result.current).toBe(2)
      rerender({ on: false })
      expect(result.current).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it("shares one animationClock timer across concurrent active hooks", () => {
    jest.useFakeTimers()
    try {
      const a = renderHook(() => useElapsedSeconds(true))
      const b = renderHook(() => useElapsedSeconds(true))
      expect(animationClock.timerCount).toBe(1)
      act(() => {
        jest.advanceTimersByTime(2000)
      })
      expect(a.result.current).toBe(2)
      expect(b.result.current).toBe(2)
      a.unmount()
      expect(animationClock.timerCount).toBe(1)
      b.unmount()
      expect(animationClock.timerCount).toBe(0)
    } finally {
      animationClock.stopAll()
      jest.useRealTimers()
    }
  })
})
