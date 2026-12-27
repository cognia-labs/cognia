import * as vector from "@cognia/vector/backend-readiness"
import {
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
    vector.clearStorageBackendReadiness()
  })

  it("uses safe defaults for logger and readiness", () => {
    expect(() => getRAGLogger().warn("noop")).not.toThrow()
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

  it("applies the same readiness rules without sharing the vector registry", () => {
    const probe = vector.updateStorageBackendReadiness({
      id: "constructor",
      state: "reachable",
      metadata: { source: "probe" },
    })
    expect(getStorageBackendReadiness(probe.id)).toBeUndefined()

    const result = updateStorageBackendReadiness({ id: probe.id, state: "operational" })
    expect(result.label).toBe(probe.id)
    expect(probe.label).toBe(probe.id)
    expect(result.metadata).toBeUndefined()
    expect(vector.getStorageBackendReadiness(probe.id)).toBe(probe)

    resetRAGRuntimeAdaptersForTesting()
    expect(getStorageBackendReadiness(probe.id)).toBeUndefined()
    expect(vector.getStorageBackendReadiness(probe.id)).toBe(probe)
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
