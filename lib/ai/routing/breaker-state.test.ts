import { deploymentBreakerState, providerBreakerState } from "./breaker-state"
import { useCircuitBreakerStore } from "@/stores/settings/circuit-breaker-store"
import { useInFlightStore } from "@/stores/settings/in-flight-store"

const breaker = () => useCircuitBreakerStore.getState()
const inFlight = () => useInFlightStore.getState()

beforeEach(() => {
  breaker().resetAll()
  breaker().setEnabled(true)
  breaker().setSettings({ failureThreshold: 1, cooldownMs: 60_000 })
  inFlight().__resetForTesting()
})

describe("providerBreakerState", () => {
  it("is closed for a provider nothing was recorded for", () => {
    expect(providerBreakerState("openai")).toBe("closed")
  })

  it("does not count a tripped model against its provider or its other models", () => {
    breaker().recordFailure("openai", { modelId: "gpt-4o" })
    expect(deploymentBreakerState("openai::gpt-4o")).toBe("open")
    expect(deploymentBreakerState("openai::gpt-4o-mini")).toBe("closed")
    expect(providerBreakerState("openai")).toBe("closed")
  })

  it("is open for failures recorded without a model", () => {
    breaker().recordFailure("q")
    expect(providerBreakerState("q")).toBe("open")
  })
})

describe("a breaker whose cooldown has passed", () => {
  beforeEach(() => {
    breaker().setSettings({ failureThreshold: 1, cooldownMs: 0 })
    breaker().recordFailure("openai", { modelId: "gpt-4o" })
  })

  it("lets one request through and holds the rest until it ends", () => {
    expect(deploymentBreakerState("openai::gpt-4o")).toBe("half-open")

    inFlight().begin("s1", "openai", { modelId: "gpt-4o" })
    expect(deploymentBreakerState("openai::gpt-4o")).toBe("open")

    inFlight().settle("s1")
    expect(deploymentBreakerState("openai::gpt-4o")).toBe("half-open")
  })
})

it("holds nothing back once the user switches breakers off", () => {
  breaker().recordFailure("openai", { modelId: "gpt-4o" })
  breaker().setEnabled(false)
  expect(deploymentBreakerState("openai::gpt-4o")).toBe("closed")
  expect(providerBreakerState("openai")).toBe("closed")
})
