import { __resetBreakerForTesting, recordFusionFault } from "./breaker"
import {
  breakerThresholdOf,
  routerFusionExplicitGate,
  routerFusionGate,
  routerFusionOn,
} from "./feature-gate"

describe("routerFusionGate", () => {
  beforeEach(() => __resetBreakerForTesting())

  it("[ACC:OFF-01] keeps chat, the gateway and paired devices off for a row that never set them", () => {
    for (const surface of [
      "chat",
      "gatewayRuns",
      "gatewayPassthroughLedger",
      "companion",
    ] as const) {
      expect(routerFusionGate({}, surface)).toBe("off")
      expect(routerFusionGate({ routerFusion: null }, surface)).toBe("off")
    }
  })

  it("records background and Agent/workflow calls for a row that never set them", () => {
    expect(routerFusionGate({}, "utilityLedger")).toBe("on")
    expect(routerFusionGate({ routerFusion: {} }, "agentsWorkflows")).toBe("on")
    // A switch the person set wins over the default.
    expect(
      routerFusionGate({ routerFusion: { surfaces: { utilityLedger: false } } }, "utilityLedger")
    ).toBe("off")
    expect(routerFusionGate({ routerFusion: { enabled: false } }, "utilityLedger")).toBe("off")
  })

  it("routes nothing before the settings row is read", () => {
    expect(routerFusionGate(undefined, "utilityLedger")).toBe("off")
    expect(routerFusionGate(null, "agentsWorkflows")).toBe("off")
    expect(routerFusionExplicitGate(undefined, "chat")).toBe("off")
    expect(routerFusionOn(null)).toBe(false)
  })

  it("needs the master switch and the surface switch", () => {
    expect(routerFusionGate({ routerFusion: { enabled: true } }, "chat")).toBe("off")
    expect(
      routerFusionGate({ routerFusion: { enabled: false, surfaces: { chat: true } } }, "chat")
    ).toBe("off")
    const on = { routerFusion: { enabled: true, surfaces: { chat: true } } }
    expect(routerFusionGate(on, "chat")).toBe("on")
    expect(routerFusionGate(on, "gatewayRuns")).toBe("off")
  })

  it("reports tripped from the live breaker or a persisted trip, but only when on", () => {
    const on = { routerFusion: { enabled: true, surfaces: { chat: true } } }
    recordFusionFault("chat", "db_unavailable", 1)
    expect(routerFusionGate(on, "chat")).toBe("tripped")
    // Off wins over tripped: the user turned the surface off, so nothing changes.
    expect(
      routerFusionGate({ routerFusion: { enabled: false, surfaces: { chat: true } } }, "chat")
    ).toBe("off")

    __resetBreakerForTesting()
    const persisted = {
      routerFusion: {
        enabled: true,
        surfaces: { chat: true },
        trippedSurfaces: { chat: { trippedAt: 5, reason: "import_failed" } },
      },
    }
    expect(routerFusionGate(persisted, "chat")).toBe("tripped")
  })

  it("opens explicit work with the master switch alone, and closes it on the surface's breaker", () => {
    // Chat routing off: ordinary turns stay untouched, a chosen Panel still runs.
    expect(routerFusionGate({}, "chat")).toBe("off")
    expect(routerFusionExplicitGate({}, "chat")).toBe("on")
    expect(routerFusionOn({})).toBe(true)
    expect(routerFusionExplicitGate({ routerFusion: { enabled: false } }, "chat")).toBe("off")
    expect(routerFusionOn({ routerFusion: { enabled: false } })).toBe(false)
    recordFusionFault("chat", "db_unavailable", 1)
    expect(routerFusionExplicitGate({}, "chat")).toBe("tripped")
  })

  it("reads the breaker threshold defensively", () => {
    expect(breakerThresholdOf(undefined)).toBe(3)
    expect(breakerThresholdOf({ routerFusion: { breakerThreshold: 5 } as never })).toBe(5)
    expect(breakerThresholdOf({ routerFusion: { breakerThreshold: 0 } as never })).toBe(3)
    expect(breakerThresholdOf({ routerFusion: { breakerThreshold: "7" } as never })).toBe(3)
  })
})
