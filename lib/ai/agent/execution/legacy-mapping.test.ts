import { executionKindFromTools, routePolicyFromProxyMode } from "./legacy-mapping"

describe("routePolicyFromProxyMode", () => {
  const desktop = { isHeadlessManaged: false }
  const headless = { isHeadlessManaged: true }

  it("maps the three explicit modes verbatim", () => {
    expect(routePolicyFromProxyMode("always", desktop)).toBe("gateway-required")
    expect(routePolicyFromProxyMode("preferred", desktop)).toBe("gateway-preferred")
    expect(routePolicyFromProxyMode("never", desktop)).toBe("direct")
    // Explicit modes win over environment defaults.
    expect(routePolicyFromProxyMode("never", headless)).toBe("direct")
  })

  it("defaults to gateway-preferred on desktop, gateway-required on headless/managed", () => {
    expect(routePolicyFromProxyMode(undefined, desktop)).toBe("gateway-preferred")
    expect(routePolicyFromProxyMode(undefined, headless)).toBe("gateway-required")
  })
})

describe("executionKindFromTools", () => {
  it("explicit policy ⇒ agent / no fallback / not migrated", () => {
    expect(executionKindFromTools({ hasExplicitPolicy: true, toolsEnabled: true })).toEqual({
      executionKind: "agent",
      fallbackPolicy: "none",
      legacyMigrated: false,
    })
  })

  it("toolsEnabled: false ⇒ intentional completion", () => {
    expect(executionKindFromTools({ toolsEnabled: false })).toEqual({
      executionKind: "completion",
      fallbackPolicy: "none",
      legacyMigrated: false,
    })
  })

  it("toolsEnabled absent (legacy text caller) ⇒ intentional completion", () => {
    expect(executionKindFromTools({})).toEqual({
      executionKind: "completion",
      fallbackPolicy: "none",
      legacyMigrated: false,
    })
  })

  it("toolsEnabled + requireTools ⇒ required tools, fail closed", () => {
    expect(executionKindFromTools({ toolsEnabled: true, requireTools: true })).toEqual({
      executionKind: "agent",
      fallbackPolicy: "none",
      legacyMigrated: false,
    })
  })

  it("legacy toolsEnabled without requireTools ⇒ explicit completion fallback + legacyMigrated", () => {
    expect(executionKindFromTools({ toolsEnabled: true })).toEqual({
      executionKind: "agent",
      fallbackPolicy: "completion",
      legacyMigrated: true,
    })
    expect(executionKindFromTools({ toolsEnabled: true, requireTools: false })).toEqual({
      executionKind: "agent",
      fallbackPolicy: "completion",
      legacyMigrated: true,
    })
  })
})
