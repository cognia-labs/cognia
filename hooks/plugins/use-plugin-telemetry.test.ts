/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import { act, renderHook, waitFor } from "@testing-library/react"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { mergePluginTelemetryDeltas } from "@/lib/db/plugin-telemetry"
import { emptyLatencyBuckets } from "@/lib/plugin/telemetry/latency"

import { useHourTick, usePluginTelemetry } from "./use-plugin-telemetry"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HOUR = 3_600_000

function delta(calls: number, failures = 0) {
  const latencyBuckets = emptyLatencyBuckets()
  latencyBuckets[3] = calls
  return {
    pluginId: "p",
    hourStart: Math.floor(Date.now() / HOUR) * HOUR,
    channel: "tool" as const,
    name: "run",
    calls,
    failures,
    totalMs: calls * 15,
    latencyBuckets,
  }
}

describe("usePluginTelemetry", () => {
  it("summarizes the stored window and follows new flushes", async () => {
    await mergePluginTelemetryDeltas([delta(3, 1)])
    const { result } = renderHook(() => usePluginTelemetry("p", "24h"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.summary).toMatchObject({
      pluginId: "p",
      range: "24h",
      totals: { calls: 3, failures: 1 },
    })
    expect(result.current.summary?.series).toHaveLength(24)

    await act(() => mergePluginTelemetryDeltas([delta(2)]))
    await waitFor(() => expect(result.current.summary?.totals.calls).toBe(5))
  })

  it("does not show the previous range's result while the next one loads", async () => {
    await mergePluginTelemetryDeltas([delta(1)])
    const { result, rerender } = renderHook(({ range }) => usePluginTelemetry("p", range), {
      initialProps: { range: "24h" as "24h" | "7d" },
    })
    await waitFor(() => expect(result.current.summary?.range).toBe("24h"))
    rerender({ range: "7d" })
    expect(result.current.summary?.range ?? "7d").toBe("7d")
    await waitFor(() => expect(result.current.summary?.range).toBe("7d"))
    expect(result.current.summary?.series).toHaveLength(28)
  })

  it("is idle without a plugin", () => {
    const { result } = renderHook(() => usePluginTelemetry(null, "30d"))
    expect(result.current).toEqual({ summary: null, loading: false })
  })
})

describe("useHourTick", () => {
  afterEach(() => jest.useRealTimers())

  it("ticks at each hour boundary and stops when unmounted", () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date(Date.UTC(2026, 11, 18, 10, 59, 30)))
    const { result, unmount } = renderHook(() => useHourTick())
    expect(result.current).toBe(0)
    act(() => jest.advanceTimersByTime(29_000))
    expect(result.current).toBe(0)
    act(() => jest.advanceTimersByTime(1_100))
    expect(result.current).toBe(1)
    act(() => jest.advanceTimersByTime(HOUR))
    expect(result.current).toBe(2)
    unmount()
    expect(jest.getTimerCount()).toBe(0)
  })
})
