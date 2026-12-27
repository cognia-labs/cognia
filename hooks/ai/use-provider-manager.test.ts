/**
 * @jest-environment jsdom
 *
 * Provider-manager hooks project the live routing telemetry store into the
 * compact shape consumed by provider UI components.
 */

import { renderHook, act } from "@testing-library/react"
import { useProviderManager } from "./use-provider-manager"

const metricsState = {
  metrics: {} as Record<
    string,
    {
      providerId: string
      totalRequests: number
      totalSuccesses: number
      totalErrors: number
      successRate: number
      latencyP95: number
    }
  >,
}

jest.mock("@/stores/settings/health-metrics-store", () => ({
  useHealthMetricsStore: <T>(selector: (state: typeof metricsState) => T): T =>
    selector(metricsState),
}))

describe("useProviderManager", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    metricsState.metrics = {}
  })

  it("projects latency and reliability, and says nothing before the first request", () => {
    const base = { providerId: "openai", totalRequests: 0, totalSuccesses: 0, totalErrors: 0 }
    metricsState.metrics = {
      openai: { ...base, totalRequests: 10, totalErrors: 2, successRate: 0.8, latencyP95: 420 },
      groq: { ...base, successRate: 1, latencyP95: 0 },
    }
    const { providers } = renderHook(() => useProviderManager()).result.current
    expect(providers.openai).toEqual({
      status: "degraded",
      latencyMs: 420,
      errorRate: 0.2,
      successRate: 0.8,
      totalRequests: 10,
    })
    expect(providers.groq).toMatchObject({ status: "unknown", errorRate: 0, successRate: 0 })
  })

  it("projects every provider currently present in the metrics store", () => {
    metricsState.metrics = {
      openai: {
        providerId: "openai",
        totalRequests: 4,
        totalSuccesses: 4,
        totalErrors: 0,
        successRate: 1,
        latencyP95: 120,
      },
    }
    const { result } = renderHook(() => useProviderManager())
    expect(result.current.providers.openai).toEqual({
      status: "healthy",
      latencyMs: 120,
      errorRate: 0,
      successRate: 1,
      totalRequests: 4,
    })
    expect(result.current.isLoading).toBe(false)
  })

  it("exposes a refresh() that resolves with undefined", async () => {
    const { result } = renderHook(() => useProviderManager())
    await expect(
      act(async () => {
        await result.current.refresh()
      })
    ).resolves.toBeUndefined()
  })
})
