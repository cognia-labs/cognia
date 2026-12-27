import {
  __TESTING__,
  beginProviderAttempt,
  getMissingProviderTraceContextCount,
  recordProviderOutcome,
} from "./provider-telemetry"
import {
  __resetForTesting as resetAffinity,
  getSessionDeployment,
  pinSessionDeployment,
} from "@cognia/provider-routing/session-affinity-store"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"
import { providerBreakerState } from "@/lib/ai/routing/breaker-state"
import { setUsagePricingSettingsSource } from "@/lib/usage/usage-ledger"
import { useCircuitBreakerStore } from "@/stores/settings/circuit-breaker-store"
import { useInFlightStore } from "@/stores/settings/in-flight-store"
import { useProviderCostMirrorStore } from "@/stores/settings/provider-cost-mirror-store"
import { useRateLimitStore } from "@/stores/settings/rate-limit-store"

// Define the spy INSIDE the factory (hoisting/TDZ: the factory can run during
// top-level imports, before any outer const initializes). Real helpers like
// `localDayString` pass through so the mirror store keeps working.
jest.mock("@/lib/db/provider-cost-daily", () => ({
  ...jest.requireActual("@/lib/db/provider-cost-daily"),
  incrementProviderCost: jest.fn().mockResolvedValue(undefined),
}))

import { incrementProviderCost as incrementProviderCostImport } from "@/lib/db/provider-cost-daily"
const incrementProviderCost = incrementProviderCostImport as jest.Mock

// Spy on the agent-trace child-span emission while keeping the rest of the
// emitter real. Mock fn defined inside the factory (TDZ).
jest.mock("@cognia/agent-trace/emitter", () => ({
  ...jest.requireActual("@cognia/agent-trace/emitter"),
  emitFinishedSpan: jest.fn(),
}))
import { emitFinishedSpan as emitFinishedSpanImport } from "@cognia/agent-trace/emitter"
const emitFinishedSpan = emitFinishedSpanImport as jest.Mock

const mockVerdict = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/ai/routing/provider-credential", () => ({
  recordCredentialVerdict: (...args: unknown[]) => mockVerdict(...args),
}))

/** Let the fire-and-forget dynamic import + .then chain settle. */
async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe("recordProviderOutcome", () => {
  beforeEach(() => mockVerdict.mockClear())

  it("positions a completed provider span before the observation time", () => {
    const clock = jest.spyOn(Date, "now").mockReturnValue(20000)
    try {
      recordProviderOutcome({
        providerId: "openai",
        ok: true,
        latencyMs: 5000,
        sessionId: "s",
        traceId: "a".repeat(32),
        parentSpanId: "b".repeat(16),
      })
      expect(emitFinishedSpan).toHaveBeenCalledWith(
        expect.objectContaining({ startTime: 15000, endTime: 20000, durationMs: 5000 })
      )
    } finally {
      clock.mockRestore()
    }
  })

  it("counts a failed request without inventing a zero-latency sample", () => {
    recordProviderOutcome({ providerId: "p", ok: true, latencyMs: 10000 })
    recordProviderOutcome({ providerId: "p", ok: false, errorMessage: "failed" })
    expect(useHealthMetricsStore.getState().getMetrics("p")).toMatchObject({
      totalRequests: 2,
      totalErrors: 1,
      latencyAvg: 10000,
      latencySampleCount: 1,
    })
  })
  it("counts and warns when a session outcome has no trace id", () => {
    __TESTING__.resetMissingTraceContextCount()
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})

    recordProviderOutcome({
      providerId: "anthropic",
      ok: true,
      latencyMs: 10,
      sessionId: "session-without-trace",
    })

    expect(getMissingProviderTraceContextCount()).toBe(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("traceId"),
      expect.objectContaining({ providerId: "anthropic" })
    )
    warn.mockRestore()
  })

  beforeEach(() => {
    useHealthMetricsStore.getState().resetAll()
    useCircuitBreakerStore.getState().resetAll()
    useCircuitBreakerStore.getState().setEnabled(true)
    useCircuitBreakerStore.getState().setSettings({ failureThreshold: 2 })
    useProviderCostMirrorStore.getState().reset()
    useRateLimitStore.getState().reset()
    resetAffinity()
    incrementProviderCost.mockClear()
    emitFinishedSpan.mockClear()
    emitFinishedSpan.mockReset()
  })

  it("records a success into health metrics and the breaker", () => {
    recordProviderOutcome({
      providerId: "openai",
      ok: true,
      latencyMs: 120,
      estimatedCostUsd: 0.01,
    })
    const m = useHealthMetricsStore.getState().getMetrics("openai")
    expect(m.totalRequests).toBe(1)
    expect(m.totalSuccesses).toBe(1)
    expect(m.totalCost).toBeCloseTo(0.01)
    expect(providerBreakerState("openai")).toBe("closed")
  })

  it("trips the breaker after repeated failures", () => {
    recordProviderOutcome({ providerId: "openai", ok: false, latencyMs: 50, errorMessage: "500" })
    expect(providerBreakerState("openai")).toBe("closed")
    recordProviderOutcome({ providerId: "openai", ok: false, latencyMs: 50, errorMessage: "500" })
    expect(providerBreakerState("openai")).toBe("open")
    const m = useHealthMetricsStore.getState().getMetrics("openai")
    expect(m.totalErrors).toBe(2)
    expect(m.lastErrorMessage).toBe("500")
  })

  it.each([
    ["prompt is too long: 224864 tokens > 200000 maximum", 400],
    ["the response was blocked by the content filter", 400],
    ["invalid_request_error: messages must not be empty", 400],
  ])(
    "does not hold the request's own fault against the provider: %s",
    (errorMessage, httpStatus) => {
      for (let i = 0; i < 3; i++) {
        recordProviderOutcome({ providerId: "openai", ok: false, errorMessage, httpStatus })
      }
      expect(providerBreakerState("openai")).toBe("closed")
      expect(useHealthMetricsStore.getState().getMetrics("openai").totalErrors).toBe(0)
    }
  )

  it("holds a refused key against the key, not against the provider", () => {
    const credential = { key: "sk-1" }
    for (let i = 0; i < 3; i++) {
      recordProviderOutcome({
        providerId: "openai",
        ok: false,
        errorMessage: "401 Unauthorized",
        credential,
      })
    }
    expect(mockVerdict).toHaveBeenCalledTimes(3)
    expect(mockVerdict).toHaveBeenLastCalledWith("openai", credential, {
      refused: true,
      error: "401 Unauthorized",
    })
    expect(providerBreakerState("openai")).toBe("closed")
    expect(useHealthMetricsStore.getState().getMetrics("openai").totalErrors).toBe(0)
  })

  it("believes a key again once it is accepted", () => {
    recordProviderOutcome({ providerId: "openai", ok: true, credential: { key: "sk-1" } })
    expect(mockVerdict.mock.calls).toEqual([["openai", { key: "sk-1" }, { refused: false }]])
  })

  it("says nothing of a key when the answer tells nothing about it", () => {
    const credential = { key: "sk-1" }
    recordProviderOutcome({ providerId: "openai", ok: false, errorMessage: "503", credential })
    recordProviderOutcome({ providerId: "openai", ok: true, cancelled: true, credential })
    recordProviderOutcome({ providerId: "openai", ok: false, errorMessage: "401 Unauthorized" })
    expect(mockVerdict).not.toHaveBeenCalled()
  })

  it("takes the caller's reading of a failure over the text's", () => {
    for (let i = 0; i < 2; i++) {
      recordProviderOutcome({
        providerId: "openai",
        ok: false,
        errorMessage: "ended without an answer",
        errorClass: "network",
      })
    }
    expect(providerBreakerState("openai")).toBe("open")
  })

  it("prices a call the provider gave no figure for with the user's own rate", () => {
    const uninstall = setUsagePricingSettingsSource(
      () =>
        ({
          customProviders: [
            {
              id: "relay",

              customModelMetadata: { m: { pricing: { promptPer1M: 50, completionPer1M: 0 } } },
            },
          ],
        }) as never
    )
    try {
      recordProviderOutcome({ providerId: "relay", modelId: "m", ok: true, inputTokens: 1_000_000 })
      expect(useHealthMetricsStore.getState().getMetrics("relay").totalCost).toBeCloseTo(50)
    } finally {
      uninstall()
    }
  })

  it("ignores an empty provider id", () => {
    recordProviderOutcome({ providerId: "", ok: true, latencyMs: 10 })
    expect(useHealthMetricsStore.getState().getDashboardData().global.totalRequests).toBe(0)
  })

  it("clamps a negative/NaN latency to 0", () => {
    recordProviderOutcome({ providerId: "p", ok: true, latencyMs: Number.NaN })
    expect(useHealthMetricsStore.getState().getMetrics("p").latencyAvg).toBe(0)
  })

  describe("deployment granularity", () => {
    it("routes outcomes into the modelId's deployment buckets", () => {
      recordProviderOutcome({
        providerId: "openai",
        ok: true,
        latencyMs: 100,
        modelId: "gpt-4o",
        tokensUsed: 500,
      })
      recordProviderOutcome({
        providerId: "openai",
        ok: false,
        latencyMs: 50,
        errorMessage: "500",
        modelId: "gpt-4o-mini",
      })
      recordProviderOutcome({
        providerId: "openai",
        ok: false,
        latencyMs: 50,
        errorMessage: "500",
        modelId: "gpt-4o-mini",
      })
      const health = useHealthMetricsStore.getState()
      expect(health.getDeploymentMetrics("openai::gpt-4o").totalErrors).toBe(0)
      expect(health.getDeploymentMetrics("openai::gpt-4o-mini").totalErrors).toBe(2)
      const cb = useCircuitBreakerStore.getState()
      expect(cb.getDeploymentState("openai::gpt-4o-mini")).toBe("open")
      expect(cb.getDeploymentState("openai::gpt-4o")).toBe("closed")
      expect(providerBreakerState("openai")).toBe("closed") // provider still routable
      expect(useRateLimitStore.getState().getDeploymentRate("openai::gpt-4o", Date.now()).tpm).toBe(
        500
      )
    })

    it("forwards Retry-After hints from the error text into the breaker", () => {
      for (let i = 0; i < 2; i++) {
        recordProviderOutcome({
          providerId: "openai",
          ok: false,
          latencyMs: 10,
          modelId: "gpt-4o",
          errorMessage: "429 rate limit exceeded, retry-after: 120",
        })
      }
      const b = useCircuitBreakerStore.getState().breakers["openai::gpt-4o"]
      expect(b.state.state).toBe("open")
      expect(b.state.dynamicCooldownMs).toBe(120_000)
    })

    it("prefers the structured retryAfterMs over the string-extracted one", () => {
      for (let i = 0; i < 2; i++) {
        recordProviderOutcome({
          providerId: "openai",
          ok: false,
          latencyMs: 10,
          modelId: "gpt-4o",
          // The text says 120s, but the real Retry-After header was 45s.
          errorMessage: "429 rate limit exceeded, retry-after: 120",
          httpStatus: 429,
          retryAfterMs: 45_000,
        })
      }
      const b = useCircuitBreakerStore.getState().breakers["openai::gpt-4o"]
      expect(b.state.state).toBe("open")
      expect(b.state.dynamicCooldownMs).toBe(45_000)
    })

    it("classifies off the real status when the message is unhelpful", () => {
      for (let i = 0; i < 2; i++) {
        recordProviderOutcome({
          providerId: "openai",
          ok: false,
          latencyMs: 10,
          modelId: "gpt-4o",
          errorMessage: "upstream connect error",
          httpStatus: 429,
          retryAfterMs: 30_000,
        })
      }
      const b = useCircuitBreakerStore.getState().breakers["openai::gpt-4o"]
      expect(b.state.state).toBe("open")
      expect(b.state.dynamicCooldownMs).toBe(30_000)
    })
  })

  describe("session affinity", () => {
    it("pins the session to the serving deployment on success", () => {
      recordProviderOutcome({
        providerId: "openai",
        ok: true,
        latencyMs: 10,
        modelId: "gpt-4o",
        sessionId: "s1",
      })
      expect(getSessionDeployment("s1")).toBe("openai::gpt-4o")
    })

    it("releases the pin on a permanent failure", () => {
      pinSessionDeployment("s1", "openai::gpt-4o")
      recordProviderOutcome({
        providerId: "openai",
        ok: false,
        latencyMs: 10,
        modelId: "gpt-4o",
        errorMessage: "401 Unauthorized",
        sessionId: "s1",
      })
      expect(getSessionDeployment("s1")).toBeUndefined()
    })

    it("keeps the pin on a transient failure", () => {
      pinSessionDeployment("s1", "openai::gpt-4o")
      recordProviderOutcome({
        providerId: "openai",
        ok: false,
        latencyMs: 10,
        modelId: "gpt-4o",
        errorMessage: "HTTPError 429: rate_limit_error",
        sessionId: "s1",
      })
      expect(getSessionDeployment("s1")).toBe("openai::gpt-4o")
    })

    it("does not pin without a sessionId", () => {
      recordProviderOutcome({ providerId: "openai", ok: true, latencyMs: 10, modelId: "gpt-4o" })
      expect(getSessionDeployment("")).toBeUndefined()
    })
  })

  describe("cost is no longer written here (ADR-0165)", () => {
    // This sink used to increment `providerCostDaily` from its own estimate
    // while the surface's recorder wrote `sessionUsage` separately, so the two
    // tables disagreed by construction. `lib/usage/usage-ledger.ts` now owns
    // both writes in one transaction. These tests pin the removal, because a
    // reinstated increment here would silently double-count every turn.
    it("never writes the daily rollup, even for a fully priced success", async () => {
      recordProviderOutcome({
        providerId: "openai",
        ok: true,
        latencyMs: 100,
        estimatedCostUsd: 0.05,
        modelId: "gpt-4o",
        inputTokens: 10_000,
        outputTokens: 5_000,
      })
      await flushAsync()
      expect(incrementProviderCost).not.toHaveBeenCalled()
    })

    it("leaves the budget mirror to the ledger commit", async () => {
      recordProviderOutcome({
        providerId: "openai",
        ok: true,
        latencyMs: 100,
        estimatedCostUsd: 0.05,
        modelId: "gpt-4o",
      })
      await flushAsync()
      // The mirror only ever moves now via `setBudgetMirrorSink`, which the
      // ledger calls with the COMMITTED day total rather than an optimistic add.
      expect(useProviderCostMirrorStore.getState().getTodaySpend("openai")).toBe(0)
    })

    it("still feeds the health store's cost-per-call view", async () => {
      // The health store is a live metric, not a ledger, so the locally
      // estimated figure remains the right input for it.
      recordProviderOutcome({
        providerId: "openai",
        ok: true,
        latencyMs: 100,
        modelId: "gpt-4o",
        inputTokens: 10_000,
        outputTokens: 5_000,
      })
      expect(useHealthMetricsStore.getState().getMetrics("openai").totalCost).toBeGreaterThan(0)
    })

    it("writes no rollup for a failure either", async () => {
      recordProviderOutcome({
        providerId: "openai",
        ok: false,
        latencyMs: 100,
        errorMessage: "boom",
        estimatedCostUsd: 0.05,
        modelId: "gpt-4o",
      })
      await flushAsync()
      expect(incrementProviderCost).not.toHaveBeenCalled()
      // The health store still books the attempt's cost, which is correct for
      // a live metric: a failed upstream call can bill for what it consumed.
      expect(useHealthMetricsStore.getState().getMetrics("openai").totalErrors).toBe(1)
    })
  })
})

describe("recordProviderOutcome — agent-trace provider child span", () => {
  beforeEach(() => {
    useHealthMetricsStore.getState().resetAll()
    useCircuitBreakerStore.getState().resetAll()
    useProviderCostMirrorStore.getState().reset()
    useRateLimitStore.getState().reset()
    resetAffinity()
    emitFinishedSpan.mockReset()
  })

  it("does NOT emit a span when no traceId is threaded (back-compat)", () => {
    recordProviderOutcome({
      providerId: "anthropic",
      ok: true,
      latencyMs: 100,
      modelId: "claude-opus-4-8",
      sessionId: "s1",
    })
    expect(emitFinishedSpan).not.toHaveBeenCalled()
  })

  it("does NOT emit a span when traceId is present but sessionId is missing", () => {
    recordProviderOutcome({
      providerId: "anthropic",
      ok: true,
      latencyMs: 100,
      modelId: "claude-opus-4-8",
      traceId: "a".repeat(32),
      parentSpanId: "b".repeat(16),
    })
    expect(emitFinishedSpan).not.toHaveBeenCalled()
  })

  it("emits exactly one child span nested under the root with usage + cost on success", () => {
    recordProviderOutcome({
      providerId: "anthropic",
      ok: true,
      latencyMs: 240,
      estimatedCostUsd: 0.012,
      modelId: "claude-opus-4-8",
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 200,
      cacheCreationTokens: 50,
      sessionId: "s1",
      traceId: "a".repeat(32),
      parentSpanId: "b".repeat(16),
      surface: "chat",
    })
    expect(emitFinishedSpan).toHaveBeenCalledTimes(1)
    expect(emitFinishedSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: "a".repeat(32),
        parentSpanId: "b".repeat(16),
        operationName: "chat",
        providerName: "anthropic",
        sessionId: "s1",
        surface: "chat",
        requestModel: "claude-opus-4-8",
        responseModel: "claude-opus-4-8",
        durationMs: 240,
        usage: {
          inputTokens: 1000,
          outputTokens: 500,
          cacheCreationTokens: 50,
          cacheReadTokens: 200,
        },
        costUsdEstimate: 0.012,
        metadata: { providerId: "anthropic", accountingParentSpanId: "b".repeat(16) },
      })
    )
    const span = emitFinishedSpan.mock.calls[0][0]
    expect(span.errorType).toBeUndefined()
  })

  it("buckets a non-anthropic provider to openai with the true id in metadata", () => {
    recordProviderOutcome({
      providerId: "openai",
      ok: true,
      latencyMs: 50,
      modelId: "gpt-4o",
      sessionId: "s1",
      traceId: "a".repeat(32),
      parentSpanId: "b".repeat(16),
    })
    expect(emitFinishedSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        providerName: "openai",
        surface: "chat",
        metadata: { providerId: "openai", accountingParentSpanId: "b".repeat(16) },
      })
    )
  })

  it("maps a failure to errorType/errorMessage on the span", () => {
    recordProviderOutcome({
      providerId: "anthropic",
      ok: false,
      latencyMs: 0,
      errorMessage: "overloaded",
      modelId: "claude-opus-4-8",
      sessionId: "s1",
      traceId: "a".repeat(32),
      parentSpanId: "b".repeat(16),
    })
    expect(emitFinishedSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: "provider_error",
        errorMessage: "overloaded",
      })
    )
  })

  it("does not throw when span emission fails", () => {
    emitFinishedSpan.mockImplementation(() => {
      throw new Error("emitter boom")
    })
    expect(() =>
      recordProviderOutcome({
        providerId: "anthropic",
        ok: true,
        latencyMs: 100,
        modelId: "claude-opus-4-8",
        sessionId: "s1",
        traceId: "a".repeat(32),
        parentSpanId: "b".repeat(16),
      })
    ).not.toThrow()
  })

  it("charges RPM/TPM on client cancellation while skipping health metrics and circuit breaker (F10, F12)", () => {
    const rateBefore = useRateLimitStore.getState().getDeploymentRate("openai::gpt-4o", Date.now())
    const healthBefore = useHealthMetricsStore.getState().getMetrics("openai")
    const cbBefore = providerBreakerState("openai")

    recordProviderOutcome({
      providerId: "openai",
      modelId: "gpt-4o",
      ok: false,
      cancelled: true,
      latencyMs: 250,
      tokensUsed: 42,
      errorMessage: "client disconnected",
    })

    const rateAfter = useRateLimitStore.getState().getDeploymentRate("openai::gpt-4o", Date.now())
    expect(rateAfter.rpm).toBe(rateBefore.rpm + 1)
    expect(rateAfter.tpm).toBe(rateBefore.tpm + 42)
    expect(useHealthMetricsStore.getState().getMetrics("openai")).toEqual(healthBefore)
    expect(providerBreakerState("openai")).toEqual(cbBefore)
  })
})

describe("beginProviderAttempt", () => {
  const inFlight = () => useInFlightStore.getState().getDeploymentInFlight("openai::gpt-4o")

  beforeEach(() => {
    useHealthMetricsStore.getState().resetAll()
    useCircuitBreakerStore.getState().resetAll()
    useCircuitBreakerStore.getState().setEnabled(true)
    useCircuitBreakerStore.getState().setSettings({ failureThreshold: 1 })
    useInFlightStore.getState().__resetForTesting()
    useRateLimitStore.getState().reset()
  })

  const begin = (over = {}) =>
    beginProviderAttempt({ attemptKey: "a", providerId: "openai", modelId: "gpt-4o", ...over })

  it("is in flight on its deployment until it ends, and is recorded once", () => {
    const attempt = begin()
    expect(inFlight()).toBe(1)
    attempt.succeeded({ inputTokens: 10, outputTokens: 5, durationMs: 40 })
    attempt.failed({ kind: "provider", errorClass: "network", message: "late" })
    expect(inFlight()).toBe(0)
    expect(useHealthMetricsStore.getState().getDeploymentMetrics("openai::gpt-4o")).toMatchObject({
      totalRequests: 1,
      totalErrors: 0,
      latencyAvg: 40,
    })
  })

  it("records a provider's failure under the key a success would have", () => {
    begin().failed({ kind: "provider", errorClass: "server-error", message: "503" })
    expect(useCircuitBreakerStore.getState().getDeploymentState("openai::gpt-4o")).toBe("open")
  })

  it.each(["ended", "unsent"] as const)("records nothing about a provider when it %s", (kind) => {
    begin().failed({ kind, message: "stopped" })
    expect(inFlight()).toBe(0)
    expect(useHealthMetricsStore.getState().getMetrics("openai").totalRequests).toBe(0)
    expect(useCircuitBreakerStore.getState().breakers).toEqual({})
  })

  it("records nothing about a request somebody else sends and records", () => {
    const attempt = begin()
    attempt.handedOver()
    expect(inFlight()).toBe(0)
    attempt.succeeded({ inputTokens: 10, outputTokens: 5 })
    expect(useHealthMetricsStore.getState().getMetrics("openai").totalRequests).toBe(0)
  })

  it("drops a figure the runtime computed for somebody else's model", () => {
    begin({ costAuthority: false }).succeeded({ totalCostUsd: 1.23 })
    expect(useHealthMetricsStore.getState().getMetrics("openai").totalCost).toBe(0)
  })
})
