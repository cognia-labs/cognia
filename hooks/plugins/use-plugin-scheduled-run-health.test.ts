/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import type { PluginScheduledRunHealth } from "@/lib/plugin/telemetry/scheduled-run-health"

const mockGetHealth = jest.fn<Promise<PluginScheduledRunHealth>, [string, number]>()
jest.mock("@/lib/plugin/telemetry/scheduled-run-health", () => ({
  getPluginScheduledRunHealth: (pluginId: string, limit: number) => mockGetHealth(pluginId, limit),
}))

import { renderHook, waitFor } from "@testing-library/react"

import { usePluginScheduledRunHealth } from "./use-plugin-scheduled-run-health"

function health(pluginId: string): PluginScheduledRunHealth {
  return {
    pluginId,
    taskCount: 1,
    runs: [],
    counts: { pending: 0, running: 0, completed: 2, failed: 1, cancelled: 0, skipped: 0 },
    successRate: 2 / 3,
    lastFailureAt: 5,
  } as PluginScheduledRunHealth
}

beforeEach(() => {
  mockGetHealth.mockReset()
  mockGetHealth.mockImplementation(async (pluginId) => health(pluginId))
})

describe("usePluginScheduledRunHealth", () => {
  it("reads the latest ten runs by default and passes a custom limit through", async () => {
    const { result, rerender } = renderHook(
      ({ limit }) => usePluginScheduledRunHealth("p", limit),
      {
        initialProps: { limit: undefined as number | undefined },
      }
    )
    expect(result.current).toEqual({ health: null, loading: true })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.health).toEqual(health("p"))
    expect(mockGetHealth).toHaveBeenLastCalledWith("p", 10)

    rerender({ limit: 3 })
    await waitFor(() => expect(mockGetHealth).toHaveBeenLastCalledWith("p", 3))
  })

  it("never shows another plugin's runs while switching", async () => {
    const { result, rerender } = renderHook(({ id }) => usePluginScheduledRunHealth(id), {
      initialProps: { id: "p" },
    })
    await waitFor(() => expect(result.current.health?.pluginId).toBe("p"))
    rerender({ id: "q" })
    expect(result.current.health?.pluginId ?? "q").toBe("q")
    await waitFor(() => expect(result.current.health?.pluginId).toBe("q"))
  })

  it("is idle without a plugin and reads nothing", () => {
    const { result } = renderHook(() => usePluginScheduledRunHealth(null))
    expect(result.current).toEqual({ health: null, loading: false })
    expect(mockGetHealth).not.toHaveBeenCalled()
  })
})
