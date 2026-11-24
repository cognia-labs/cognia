import {
  getModelContextLimits,
  getModelMaxTokens,
  getRAGLogger,
  getStorageBackendReadiness,
  resetRAGRuntimeAdaptersForTesting,
  setRAGRuntimeAdapters,
  updateStorageBackendReadiness,
} from "./runtime-adapters"

describe("RAG runtime adapters", () => {
  beforeEach(() => {
    resetRAGRuntimeAdaptersForTesting()
  })

  afterEach(() => {
    resetRAGRuntimeAdaptersForTesting()
  })

  it("uses safe defaults for logger, model limits, and readiness", () => {
    expect(() => getRAGLogger().warn("noop")).not.toThrow()
    expect(getModelMaxTokens("gpt-4o")).toBe(128000)
    expect(getModelContextLimits("unknown-model")).toEqual({
      maxTokens: 100000,
      reserveTokens: 2000,
    })
    expect(getStorageBackendReadiness("vector-qdrant")).toBeUndefined()
  })

  it("forwards logger calls through the injected adapter", () => {
    const logger = { warn: jest.fn(), error: jest.fn() }

    setRAGRuntimeAdapters({ logger })

    getRAGLogger().warn("warned", { source: "test" })
    getRAGLogger().error("failed", new Error("boom"))

    expect(logger.warn).toHaveBeenCalledWith("warned", { source: "test" })
    expect(logger.error).toHaveBeenCalledWith("failed", expect.any(Error), undefined)
  })

  it("stores readiness records locally", () => {
    updateStorageBackendReadiness({
      id: "vector-qdrant",
      state: "degraded",
      lastCheckedAt: "2026-03-19T10:30:00.000Z",
      diagnostic: {
        code: "roundtrip-failed",
        message: "Qdrant readiness failed",
        at: "2026-03-19T10:30:00.000Z",
      },
    })

    expect(getStorageBackendReadiness("vector-qdrant")).toMatchObject({
      id: "vector-qdrant",
      label: "Qdrant",
      category: "vector-provider",
      state: "degraded",
    })
  })
})
