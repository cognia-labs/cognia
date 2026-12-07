/**
 * @jest-environment jsdom
 */
import { renderHook, waitFor } from "@testing-library/react"

import type { RunSample } from "@/lib/usage/run-estimate/estimate"

jest.mock("@/lib/usage/run-estimate/load-samples", () => ({ loadRunEstimateContext: jest.fn() }))

import { loadRunEstimateContext } from "@/lib/usage/run-estimate/load-samples"

import { useRunEstimate } from "./use-run-estimate"

const loadMock = loadRunEstimateContext as jest.Mock

function sample(over: Partial<RunSample> = {}): RunSample {
  return {
    surface: "team",
    harness: "builtin",
    modelFamily: null,
    endedAt: Date.now() - 1000,
    durationMs: 60_000,
    tokens: {
      input: 1000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    },
    stoppedEarly: false,
    ...over,
  }
}

const context = {
  samples: [
    ...Array.from({ length: 6 }, () => sample()),
    ...Array.from({ length: 6 }, () => sample({ surface: "goal", durationMs: 180_000 })),
  ],
  resolvePreset: () => undefined,
}

beforeEach(() => {
  loadMock.mockReset()
})

describe("useRunEstimate", () => {
  it("stays idle and reads nothing without a query", () => {
    const { result } = renderHook(() => useRunEstimate(null))
    expect(result.current).toEqual({ status: "idle", estimate: null, dormant: false })
    expect(loadMock).not.toHaveBeenCalled()
  })

  it("loads history once and re-estimates when the query changes", async () => {
    loadMock.mockResolvedValue(context)
    const { result, rerender } = renderHook(
      ({ surface }: { surface: "team" | "goal" }) => useRunEstimate({ surface }),
      { initialProps: { surface: "team" as "team" | "goal" } }
    )
    expect(result.current.status).toBe("loading")
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.estimate?.durationMs?.p50).toBe(60_000)
    rerender({ surface: "goal" })
    expect(result.current.estimate?.durationMs?.p50).toBe(180_000)
    expect(loadMock).toHaveBeenCalledTimes(1)
  })

  it("reports dormant for bot queries without reading history", () => {
    const { result } = renderHook(() => useRunEstimate({ surface: "bot" }))
    expect(result.current).toEqual({ status: "ready", estimate: null, dormant: true })
    expect(loadMock).not.toHaveBeenCalled()
  })

  it("reports an error when history cannot be read", async () => {
    loadMock.mockRejectedValue(new Error("db closed"))
    const { result } = renderHook(() => useRunEstimate({ surface: "goal" }))
    await waitFor(() => expect(result.current.status).toBe("error"))
    expect(result.current.estimate).toBeNull()
  })
})
