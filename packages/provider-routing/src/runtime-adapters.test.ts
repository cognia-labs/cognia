import {
  getProviderRoutingRuntimeAdapters,
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "./runtime-adapters"

describe("provider-routing runtime adapters", () => {
  afterEach(() => {
    resetProviderRoutingRuntimeAdaptersForTesting()
  })

  it("forwards the cancellation signal to the installed embedding adapter", async () => {
    const embed = jest.fn().mockResolvedValue([[1]])
    setProviderRoutingRuntimeAdapters({
      semanticToolRouterDeps: {
        listRoutes: async () => [],
        embed,
        cacheRouteEmbeddings: jest.fn(),
      },
    })
    const abortSignal = new AbortController().signal
    const config = { provider: "transformersjs", model: "local", abortSignal }
    await getProviderRoutingRuntimeAdapters().semanticToolRouterDeps!.embed(["query"], config)
    expect(embed.mock.calls[0][1].abortSignal).toBe(abortSignal)
  })

  it("provides safe defaults when the host has not wired live stores", () => {
    const runtime = getProviderRoutingRuntimeAdapters()

    expect(runtime.getHealthMetrics("openai")).toBeUndefined()
    expect(runtime.getCircuitBreakerState("openai")).toBe("closed")
    expect(runtime.getTodaySpend("openai")).toBe(0)
    expect(runtime.getRate("openai")).toEqual({ rpm: 0, tpm: 0 })
    expect(runtime.getInFlight("openai")).toBe(0)
  })

  it("forwards calls through injected live-store adapters", () => {
    setProviderRoutingRuntimeAdapters({
      getHealthMetrics: (providerId) =>
        providerId === "openai"
          ? ({
              providerId,
              totalRequests: 1,
              successRate: 1,
              averageLatency: 100,
              latencyP50: 100,
              latencyP95: 100,
              errorRate: 0,
              totalCost: 0,
              lastUpdated: 1,
            } as never)
          : undefined,
      getCircuitBreakerState: () => "open",
      getTodaySpend: () => 4.2,
      getRate: () => ({ rpm: 2, tpm: 100 }),
      getInFlight: () => 3,
    })

    const runtime = getProviderRoutingRuntimeAdapters()

    expect(runtime.getHealthMetrics("openai")?.totalRequests).toBe(1)
    expect(runtime.getCircuitBreakerState("openai")).toBe("open")
    expect(runtime.getTodaySpend("openai")).toBe(4.2)
    expect(runtime.getRate("openai")).toEqual({ rpm: 2, tpm: 100 })
    expect(runtime.getInFlight("openai")).toBe(3)
  })
})
