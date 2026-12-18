/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

import {
  getPluginRateLimiter,
  RATE_LIMIT_OVERRIDES_STORAGE_KEY,
  resetPluginRateLimiter,
} from "@/lib/plugin/security/rate-limiter"

import {
  RATE_LIMIT_COALESCE_MS,
  RATE_LIMIT_REFILL_TICK_MS,
  usePluginRateLimits,
} from "./use-plugin-rate-limits"

beforeEach(() => {
  jest.useFakeTimers()
  jest.setSystemTime(new Date("2026-12-18T10:00:00Z"))
  window.localStorage.clear()
  resetPluginRateLimiter()
})

afterEach(() => {
  resetPluginRateLimiter()
  jest.useRealTimers()
})

function bucket(result: { current: ReturnType<typeof usePluginRateLimits> }, key: string) {
  return result.current.buckets?.find((entry) => entry.key === key)
}

describe("usePluginRateLimits", () => {
  it("lists every limit with its default and no buckets without a plugin", () => {
    const { result } = renderHook(() => usePluginRateLimits())
    expect(result.current.buckets).toBeNull()
    expect(result.current.limits.find((entry) => entry.key === "shell:execute")).toEqual({
      key: "shell:execute",
      capacity: 10,
      refillPerSecond: 0.2,
      defaultCapacity: 10,
      defaultRefillPerSecond: 0.2,
      overridden: false,
    })
    expect(jest.getTimerCount()).toBe(0)
  })

  it("follows spending coalesced, refills on a tick, and goes quiet once every bucket is full", () => {
    const { result, unmount } = renderHook(() => usePluginRateLimits("p"))
    expect(bucket(result, "process:spawn")).toMatchObject({
      capacity: 5,
      tokens: 5,
      utilization: 0,
    })

    const limiter = getPluginRateLimiter()
    act(() => {
      limiter.check("p", "process:spawn")
      limiter.check("p", "process:spawn")
    })
    // Coalesced: nothing re-reads until the window closes.
    expect(bucket(result, "process:spawn")?.tokens).toBe(5)
    act(() => jest.advanceTimersByTime(RATE_LIMIT_COALESCE_MS))
    expect(bucket(result, "process:spawn")?.tokens).toBeCloseTo(3 + 0.1 * 0.1, 5)
    expect(bucket(result, "process:spawn")?.utilization).toBeGreaterThan(0)

    // process:spawn refills 0.1/s: twenty seconds brings it back to full.
    act(() => jest.advanceTimersByTime(RATE_LIMIT_REFILL_TICK_MS))
    expect(bucket(result, "process:spawn")?.tokens).toBeCloseTo(3 + 0.1 * 1.1, 5)
    act(() => jest.advanceTimersByTime(20 * RATE_LIMIT_REFILL_TICK_MS))
    expect(bucket(result, "process:spawn")?.tokens).toBe(5)
    expect(jest.getTimerCount()).toBe(0)

    act(() => {
      limiter.check("p", "process:spawn")
    })
    expect(jest.getTimerCount()).toBe(1)
    unmount()
    expect(jest.getTimerCount()).toBe(0)
  })

  it("only shows the given plugin's buckets", () => {
    const { result } = renderHook(() => usePluginRateLimits("p"))
    act(() => {
      getPluginRateLimiter().check("q", "shell:execute")
      jest.advanceTimersByTime(RATE_LIMIT_COALESCE_MS)
    })
    expect(bucket(result, "shell:execute")?.tokens).toBe(10)
  })

  it("saves, applies and resets a limit, and refuses one out of bounds", () => {
    const { result } = renderHook(() => usePluginRateLimits("p"))
    act(() => {
      result.current.update("shell:execute", { capacity: 3, refillPerSecond: 0.5 })
      jest.advanceTimersByTime(RATE_LIMIT_COALESCE_MS)
    })
    expect(result.current.limits.find((entry) => entry.key === "shell:execute")).toMatchObject({
      capacity: 3,
      refillPerSecond: 0.5,
      overridden: true,
    })
    expect(bucket(result, "shell:execute")).toMatchObject({ capacity: 3, tokens: 3 })
    expect(
      JSON.parse(window.localStorage.getItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY) ?? "{}")
    ).toEqual({
      "shell:execute": { capacity: 3, refillPerSecond: 0.5 },
    })

    expect(() =>
      result.current.update("shell:execute", { capacity: 0, refillPerSecond: 1 })
    ).toThrow(RangeError)

    act(() => {
      result.current.reset("shell:execute")
      jest.advanceTimersByTime(RATE_LIMIT_COALESCE_MS)
    })
    expect(result.current.limits.find((entry) => entry.key === "shell:execute")).toMatchObject({
      capacity: 10,
      overridden: false,
    })
  })

  it("applies a limit another window saved", () => {
    const { result } = renderHook(() => usePluginRateLimits())
    act(() => {
      const value = JSON.stringify({ "fs:read": { capacity: 7, refillPerSecond: 1 } })
      window.localStorage.setItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY, value)
      window.dispatchEvent(
        new StorageEvent("storage", { key: RATE_LIMIT_OVERRIDES_STORAGE_KEY, newValue: value })
      )
      jest.advanceTimersByTime(RATE_LIMIT_COALESCE_MS)
    })
    expect(result.current.limits.find((entry) => entry.key === "fs:read")).toMatchObject({
      capacity: 7,
      overridden: true,
    })
  })
})
