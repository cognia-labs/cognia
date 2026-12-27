import {
  getRoutingStrategy,
  registerRoutingStrategy,
  unregisterRoutingStrategy,
  unregisterRoutingStrategiesByPlugin,
  listRoutingStrategies,
  __resetRoutingStrategiesForTesting,
} from "./strategy-registry"
import { leastBusySelector, makeTelemetrySnapshot } from "./strategies/built-in"
import { ProviderRoutingEngine } from "./provider-routing-engine"
import {
  DEFAULT_ROUTING_CONFIG,
  type ModelMappingEntry,
  type ModelMapping,
} from "@cognia/provider-types/model-mapping"
import type { RoutingStrategySelector } from "@cognia/provider-types/routing-strategy"

const entriesOf = (...providerIds: string[]): ModelMappingEntry[] =>
  providerIds.map((providerId) => ({ providerId, modelId: `${providerId}-model` }))

describe("strategy-registry", () => {
  afterEach(() => {
    __resetRoutingStrategiesForTesting()
  })

  it("resolves every built-in id and lists them first", () => {
    const builtIns = ["reliability", "quality", "cost", "speed", "balanced", "adaptive"]
    for (const id of [...builtIns, "least-busy"]) {
      expect(getRoutingStrategy(id)?.id).toBe(id)
    }
    const listed = listRoutingStrategies()
    expect(listed.slice(0, 7).every((s) => s.builtIn)).toBe(true)
  })

  it("registers customs, lists them with plugin tags, and unregisters by plugin", () => {
    const custom: RoutingStrategySelector = {
      id: "my-plugin:always-last",
      label: "Always last",
      select: (entries) => entries[entries.length - 1] ?? null,
    }
    expect(registerRoutingStrategy(custom, { pluginId: "my-plugin" })).toBe(true)
    expect(getRoutingStrategy("my-plugin:always-last")).toBe(custom)
    expect(listRoutingStrategies()).toContainEqual(
      expect.objectContaining({
        id: "my-plugin:always-last",
        label: "Always last",
        pluginId: "my-plugin",
      })
    )
    expect(unregisterRoutingStrategiesByPlugin("my-plugin")).toBe(1)
    expect(getRoutingStrategy("my-plugin:always-last")).toBeUndefined()
  })

  it("refuses to shadow a built-in id", () => {
    const impostor: RoutingStrategySelector = {
      id: "cost",
      select: (entries) => entries[entries.length - 1] ?? null,
    }
    expect(registerRoutingStrategy(impostor)).toBe(false)
    // The built-in stays authoritative.
    expect(getRoutingStrategy("cost")).not.toBe(impostor)
  })

  it("unregisterRoutingStrategy drops a single custom", () => {
    registerRoutingStrategy({ id: "x", select: () => null })
    expect(unregisterRoutingStrategy("x")).toBe(true)
    expect(unregisterRoutingStrategy("x")).toBe(false)
  })
})

describe("least-busy selector", () => {
  it("picks the provider with the fewest in-flight requests", () => {
    const counts: Record<string, number> = { a: 3, b: 1, c: 2 }
    const telemetry = makeTelemetrySnapshot({
      getHealthMetrics: () => undefined,
      getPricing: () => undefined,
      getInFlight: (id) => counts[id] ?? 0,
    })
    expect(leastBusySelector.select(entriesOf("a", "b", "c"), telemetry)?.providerId).toBe("b")
  })

  it("degrades to chain order when no counter is wired", () => {
    const telemetry = makeTelemetrySnapshot({
      getHealthMetrics: () => undefined,
      getPricing: () => undefined,
    })
    expect(leastBusySelector.select(entriesOf("a", "b"), telemetry)?.providerId).toBe("a")
    expect(leastBusySelector.select([], telemetry)).toBeNull()
  })
})

describe("engine ↔ registry integration", () => {
  afterEach(() => {
    __resetRoutingStrategiesForTesting()
  })

  const mappings: ModelMapping[] = [
    {
      id: "m1",
      alias: "fast",
      distribution: "priority",
      enabled: true,
      providers: entriesOf("a", "b", "c"),
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  const plan = (strategy: string, getInFlight?: (id: string) => number) =>
    new ProviderRoutingEngine(
      mappings,
      { ...DEFAULT_ROUTING_CONFIG, strategy: "quality" },
      {
        getHealthMetrics: () => undefined,
        getCircuitBreakerState: () => "closed",
        isProviderAvailable: () => true,
        getPricing: () => undefined,
        getInFlight,
      }
    ).planRoute({ surface: "chat", selection: { kind: "alias", alias: "fast" }, strategy })

  it("routes through a registered custom strategy when a request names it", async () => {
    registerRoutingStrategy({
      id: "pick-last",
      select: (entries) => entries[entries.length - 1] ?? null,
    })
    const result = await plan("pick-last")
    expect(result.selected.providerId).toBe("c")
    expect(result.strategy).toBe("pick-last")
    // The rest of the alias stays in order behind the pick.
    expect(result.orderedCandidates.map((candidate) => candidate.providerId)).toEqual([
      "c",
      "a",
      "b",
    ])
  })

  it("hands least-busy the engine's in-flight counts", async () => {
    const counts: Record<string, number> = { a: 5, b: 0, c: 2 }
    expect((await plan("least-busy", (id) => counts[id] ?? 0)).selected.providerId).toBe("b")
  })

  it("falls back to the first entry for an unknown strategy and a throwing one", async () => {
    expect((await plan("ghost-strategy")).selected.providerId).toBe("a")

    registerRoutingStrategy({
      id: "boom",
      select: () => {
        throw new Error("selector exploded")
      },
    })
    expect((await plan("boom")).selected.providerId).toBe("a")
  })
})
