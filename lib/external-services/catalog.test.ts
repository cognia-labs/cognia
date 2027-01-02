import type { ExternalCapability } from "@cognia/plugin-contract/types/external-service"
import type { PluginServiceDef } from "@cognia/plugin-contract/types/plugin/plugin-service"

import {
  __resetExternalServiceCatalogForTesting,
  getExternalCapability,
  listExternalCapabilities,
  registerExternalCapabilities,
  registerExternalServices,
  unregisterExternalServicesByPlugin,
} from "./catalog"
import { resolveCapabilityRoute } from "./routing"

const service: PluginServiceDef = {
  id: "design",
  label: "Design",
  fallbackPolicy: "confirm",
  providers: [
    {
      id: "semantic",
      kind: "mcp",
      contributionId: "design-mcp",
      priority: 100,
      surfaces: ["chat", "workflow"],
    },
    {
      id: "web",
      kind: "browser",
      contributionId: "design-web",
      priority: 10,
      surfaces: ["chat"],
    },
  ],
}

function capability(
  providerId: string,
  capabilityId: string,
  operationId?: string
): ExternalCapability {
  return {
    pluginId: "plugin-a",
    serviceId: "design",
    providerId,
    capabilityId,
    operationId,
    kind: "action",
    risk: "write",
    surfaces: ["chat"],
  }
}

beforeEach(() => __resetExternalServiceCatalogForTesting())

describe("external service capability catalog", () => {
  it("replaces a single provider snapshot atomically, including an empty result", () => {
    registerExternalServices("plugin-a", [service])
    const other = capability("web", "browser")
    const old = capability("semantic", "old")
    registerExternalCapabilities("plugin-a", "design", "web", [other])
    registerExternalCapabilities("plugin-a", "design", "semantic", [old])
    const next = capability("semantic", "current")
    expect(() =>
      registerExternalCapabilities("plugin-a", "design", "semantic", [next, other], "replace")
    ).toThrow()
    expect(listExternalCapabilities()).toEqual([other, old])
    registerExternalCapabilities("plugin-a", "design", "semantic", [next], "replace")
    expect(listExternalCapabilities()).toEqual([other, next])
    registerExternalCapabilities("plugin-a", "design", "semantic", [], "replace")
    expect(listExternalCapabilities()).toEqual([other])
  })

  it("looks a capability up without reading those of other services", () => {
    let foreignReads = 0
    registerExternalServices("demo", [
      { ...service, id: "mine" },
      { ...service, id: "other" },
    ])
    const entry = (serviceId: string, capabilityId: string): ExternalCapability => ({
      pluginId: "demo",
      serviceId,
      providerId: "semantic",
      capabilityId,
      kind: "action",
      risk: "read",
      surfaces: ["chat"],
    })
    const foreign = Array.from({ length: 50 }, (_, i) => entry("other", `c${i}`))
    registerExternalCapabilities("demo", "other", "semantic", foreign)
    registerExternalCapabilities("demo", "mine", "semantic", [entry("mine", "list")])
    for (const capability of foreign)
      Object.defineProperty(capability, "surfaces", {
        get: () => {
          foreignReads += 1
          return ["chat"]
        },
      })

    expect(
      listExternalCapabilities({ pluginId: "demo", serviceId: "mine", surface: "chat" })
    ).toEqual([entry("mine", "list")])
    expect(getExternalCapability(entry("mine", "list"))).toEqual(entry("mine", "list"))
    expect(getExternalCapability(entry("other", "missing"))).toBeUndefined()
    expect(foreignReads).toBe(0)
    unregisterExternalServicesByPlugin("demo")
    expect(listExternalCapabilities()).toEqual([])
  })

  it("registers provider capabilities and removes them with plugin lifecycle", () => {
    registerExternalServices("plugin-a", [service])
    registerExternalCapabilities("plugin-a", "design", "semantic", [
      capability("semantic", "create", "design.create"),
    ])

    expect(listExternalCapabilities({ pluginId: "plugin-a", serviceId: "design" })).toEqual([
      expect.objectContaining({ capabilityId: "create", providerId: "semantic" }),
    ])

    expect(unregisterExternalServicesByPlugin("plugin-a")).toBe(1)
    expect(listExternalCapabilities()).toEqual([])
  })

  it("routes only declared equivalent operations", () => {
    registerExternalServices("plugin-a", [service])
    registerExternalCapabilities("plugin-a", "design", "semantic", [
      capability("semantic", "create", "design.create"),
    ])
    registerExternalCapabilities("plugin-a", "design", "web", [
      capability("web", "create-with-browser", "design.create"),
      capability("web", "unrelated"),
    ])

    const route = resolveCapabilityRoute({
      pluginId: "plugin-a",
      serviceId: "design",
      operationId: "design.create",
      surface: "chat",
      unavailableProviderIds: ["semantic"],
      browserFallbackConfirmed: false,
    })

    expect(route).toEqual({
      status: "confirmation-required",
      providerId: "web",
      capabilityId: "create-with-browser",
      reason: "browser-fallback",
    })
  })

  it("never silently downgrades to browser", () => {
    registerExternalServices("plugin-a", [{ ...service, fallbackPolicy: "never" }])
    registerExternalCapabilities("plugin-a", "design", "web", [
      capability("web", "create-with-browser", "design.create"),
    ])

    expect(
      resolveCapabilityRoute({
        pluginId: "plugin-a",
        serviceId: "design",
        operationId: "design.create",
        surface: "chat",
        browserFallbackConfirmed: true,
      })
    ).toEqual({ status: "unavailable", reason: "fallback-disabled" })
  })
})
