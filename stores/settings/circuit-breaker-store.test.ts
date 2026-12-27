import { useCircuitBreakerStore } from "./circuit-breaker-store"

describe("useCircuitBreakerStore", () => {
  beforeEach(() => {
    useCircuitBreakerStore.getState().resetAll()
    useCircuitBreakerStore.getState().setEnabled(false)
    useCircuitBreakerStore
      .getState()
      .setSettings({ failureThreshold: 2, cooldownMs: 50, successThreshold: 1 })
  })

  it("records nothing while disabled", () => {
    const s = useCircuitBreakerStore.getState()
    s.recordFailure("openai")
    s.recordFailure("openai")
    s.recordFailure("openai")
    expect(useCircuitBreakerStore.getState().breakers).toEqual({})
  })

  it("opens after the failure threshold when enabled", () => {
    const s = useCircuitBreakerStore.getState()
    s.setEnabled(true)
    s.recordFailure("openai")
    expect(useCircuitBreakerStore.getState().getDeploymentState("openai::*")).toBe("closed")
    s.recordFailure("openai")
    expect(useCircuitBreakerStore.getState().getDeploymentState("openai::*")).toBe("open")
  })

  it("resetBreaker clears a tripped provider", () => {
    const s = useCircuitBreakerStore.getState()
    s.setEnabled(true)
    s.recordFailure("p")
    s.recordFailure("p")
    expect(useCircuitBreakerStore.getState().getDeploymentState("p::*")).toBe("open")
    s.resetBreaker("p")
    expect(useCircuitBreakerStore.getState().getDeploymentState("p::*")).toBe("closed")
  })

  it("a settings change reaches a breaker that is already open", () => {
    const s = useCircuitBreakerStore.getState()
    s.setEnabled(true)
    s.setSettings({ failureThreshold: 1, cooldownMs: 60_000 })
    s.recordFailure("openai", { modelId: "gpt-4o" })
    expect(useCircuitBreakerStore.getState().getDeploymentState("openai::gpt-4o")).toBe("open")
    s.setSettings({ failureThreshold: 1, cooldownMs: 0 })
    expect(useCircuitBreakerStore.getState().getDeploymentState("openai::gpt-4o")).toBe("half-open")
  })

  it("a field removed from the settings goes back to its default", () => {
    const s = useCircuitBreakerStore.getState()
    s.setSettings({ failureRateThreshold: 0.5 })
    s.setSettings({ failureThreshold: 4 })
    const st = useCircuitBreakerStore.getState()
    expect(st.settings.failureRateThreshold).toBeUndefined()
  })

  describe("deployment granularity", () => {
    it("trips one deployment and leaves the provider's others closed", () => {
      const s = useCircuitBreakerStore.getState()
      s.setEnabled(true)
      s.recordFailure("openai", { modelId: "gpt-4o" })
      s.recordFailure("openai", { modelId: "gpt-4o" })
      s.recordSuccess("openai", { modelId: "gpt-4o-mini" })
      const st = useCircuitBreakerStore.getState()
      expect(st.getDeploymentState("openai::gpt-4o")).toBe("open")
      expect(st.getDeploymentState("openai::gpt-4o-mini")).toBe("closed")
    })

    it("keyId separates breakers for multi-key rotation", () => {
      const s = useCircuitBreakerStore.getState()
      s.setEnabled(true)
      s.recordFailure("openai", { modelId: "gpt-4o", keyId: "k1" })
      s.recordFailure("openai", { modelId: "gpt-4o", keyId: "k1" })
      const st = useCircuitBreakerStore.getState()
      expect(st.getDeploymentState("openai::gpt-4o::k1")).toBe("open")
      expect(st.getDeploymentState("openai::gpt-4o::k2")).toBe("closed")
    })

    it("resetBreaker clears every deployment of the provider", () => {
      const s = useCircuitBreakerStore.getState()
      s.setEnabled(true)
      s.recordFailure("p", { modelId: "a" })
      s.recordFailure("p", { modelId: "a" })
      s.recordFailure("p")
      s.recordFailure("p")
      expect(useCircuitBreakerStore.getState().getDeploymentState("p::*")).toBe("open")
      expect(useCircuitBreakerStore.getState().getDeploymentState("p::a")).toBe("open")
      s.resetBreaker("p")
      const st = useCircuitBreakerStore.getState()
      expect(st.getDeploymentState("p::a")).toBe("closed")
      expect(st.getDeploymentState("p::*")).toBe("closed")
    })

    it("forwards retryAfterMs into the breaker's dynamic cooldown", () => {
      const s = useCircuitBreakerStore.getState()
      s.setEnabled(true)
      s.recordFailure("p", { modelId: "m", retryAfterMs: 60_000 })
      s.recordFailure("p", { modelId: "m", retryAfterMs: 60_000 })
      const b = useCircuitBreakerStore.getState().breakers["p::m"]
      expect(b.state.state).toBe("open")
      expect(b.state.dynamicCooldownMs).toBe(60_000)
    })
  })
})
