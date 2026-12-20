import { GATEWAY_BIND_TIME_FIELDS } from "@/types/gateway"

import {
  BIND_TIME_FIELD_PANEL,
  CONFIG_BACKED_PANELS,
  DEFAULT_GATEWAY_PANEL,
  GATEWAY_LOG_KEY_PARAM,
  GATEWAY_NAV_GROUPS,
  GATEWAY_NAV_ITEMS,
  GATEWAY_PANEL_SCOPED_PARAMS,
  GATEWAY_ROUTING_TAB_PARAM,
  resolveGatewayPanel,
  resolveGatewayRoutingSubTab,
} from "./nav-config"

describe("gateway nav-config", () => {
  it("exposes every grouped item in the flat list", () => {
    const grouped = GATEWAY_NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id))
    expect(GATEWAY_NAV_ITEMS.map((i) => i.id)).toEqual(grouped)
  })

  it("covers all nine panels exactly once", () => {
    const ids = GATEWAY_NAV_ITEMS.map((i) => i.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.sort()).toEqual(
      [
        "connect",
        "custom",
        "exposure",
        "keys",
        "listener",
        "logs",
        "overview",
        "routing",
        "tickets",
      ].sort()
    )
  })

  it("resolves known deep links and legacy panel redirects", () => {
    expect(resolveGatewayPanel("connect")).toBe("connect")
    expect(resolveGatewayPanel("routing")).toBe("routing")
    expect(resolveGatewayPanel("custom")).toBe("custom")
    expect(resolveGatewayPanel("reliability")).toBe("routing")
    expect(resolveGatewayPanel("upstream")).toBe("routing")
  })

  it("falls back to the default for unknown, empty and absent values", () => {
    expect(resolveGatewayPanel("nope")).toBe(DEFAULT_GATEWAY_PANEL)
    expect(resolveGatewayPanel("")).toBe(DEFAULT_GATEWAY_PANEL)
    expect(resolveGatewayPanel(null)).toBe(DEFAULT_GATEWAY_PANEL)
    expect(resolveGatewayPanel(undefined)).toBe(DEFAULT_GATEWAY_PANEL)
  })

  it("gates exactly the panels that edit the persisted config", () => {
    expect([...CONFIG_BACKED_PANELS].sort()).toEqual(
      ["connect", "custom", "exposure", "listener", "overview", "routing"].sort()
    )
  })

  it("scopes the log key filter and routing sub-tab params", () => {
    expect(GATEWAY_PANEL_SCOPED_PARAMS).toContain(GATEWAY_LOG_KEY_PARAM)
    expect(GATEWAY_PANEL_SCOPED_PARAMS).toContain(GATEWAY_ROUTING_TAB_PARAM)
  })

  it("resolves routing sub-tabs and defaults legacy reliability links to timeouts", () => {
    expect(resolveGatewayRoutingSubTab("routing", "stripping")).toBe("stripping")
    expect(resolveGatewayRoutingSubTab("reliability", null)).toBe("timeouts")
    expect(resolveGatewayRoutingSubTab("routing", "unknown")).toBe("live")
    expect(resolveGatewayRoutingSubTab(null, undefined)).toBe("live")
  })

  it("routes every bind-time field to a real panel other than the raw editor", () => {
    const ids = new Set(GATEWAY_NAV_ITEMS.map((i) => i.id))
    for (const field of GATEWAY_BIND_TIME_FIELDS) {
      expect(ids.has(BIND_TIME_FIELD_PANEL[field])).toBe(true)
      expect(BIND_TIME_FIELD_PANEL[field]).not.toBe("custom")
    }
  })
})
