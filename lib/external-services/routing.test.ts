import type { ExternalCapability } from "@cognia/plugin-contract/types/external-service"
import type { PluginServiceDef } from "@cognia/plugin-contract/types/plugin/plugin-service"

import {
  __resetExternalServiceCatalogForTesting,
  registerExternalCapabilities,
  registerExternalServices,
} from "./catalog"
import { McpRuntimeGateway } from "@/lib/mcp/runtime-gateway"
import { resolveCapabilityRoute, classifyIntegrationResponse } from "./routing"

const service = (fallbackPolicy: "never" | "confirm" = "confirm"): PluginServiceDef => ({
  id: "github",
  label: "GitHub",
  fallbackPolicy,
  providers: [
    {
      id: "api",
      kind: "integration",
      contributionId: "github-api",
      priority: 100,
      surfaces: ["chat", "workflow"],
    },
    {
      id: "web",
      kind: "browser",
      contributionId: "github-web",
      priority: 10,
      surfaces: ["chat"],
    },
    {
      id: "pending",
      kind: "mcp",
      contributionId: "github-mcp",
      priority: 200,
      surfaces: ["chat"],
      availability: "vendor-pending",
    },
  ],
})

function capability(providerId: string, id: string, operationId: string): ExternalCapability {
  return {
    pluginId: "builtin",
    serviceId: "github",
    providerId,
    capabilityId: id,
    operationId,
    kind: "action",
    risk: "write",
    surfaces: ["chat"],
  }
}

beforeEach(() => __resetExternalServiceCatalogForTesting())

describe("external capability routing", () => {
  it("prefers the selected semantic provider and ignores vendor-pending providers", () => {
    registerExternalServices("builtin", [service()])
    registerExternalCapabilities("builtin", "github", "api", [
      capability("api", "create-issue", "github.issue.create"),
    ])
    registerExternalCapabilities("builtin", "github", "pending", [
      capability("pending", "create-issue", "github.issue.create"),
    ])
    expect(
      resolveCapabilityRoute({
        pluginId: "builtin",
        serviceId: "github",
        operationId: "github.issue.create",
        surface: "chat",
        preferredProviderId: "api",
        browserFallbackConfirmed: false,
      })
    ).toEqual({ status: "resolved", providerId: "api", capabilityId: "create-issue" })
  })

  it("only offers browser fallback for an equivalent operation after confirmation", () => {
    registerExternalServices("builtin", [service()])
    registerExternalCapabilities("builtin", "github", "web", [
      capability("web", "create-issue-web", "github.issue.create"),
      capability("web", "unrelated", "github.unrelated"),
    ])
    const input = {
      pluginId: "builtin",
      serviceId: "github",
      operationId: "github.issue.create",
      surface: "chat" as const,
      unavailableProviderIds: ["api"],
    }
    expect(resolveCapabilityRoute({ ...input, browserFallbackConfirmed: false })).toEqual({
      status: "confirmation-required",
      providerId: "web",
      capabilityId: "create-issue-web",
      reason: "browser-fallback",
    })
    expect(resolveCapabilityRoute({ ...input, browserFallbackConfirmed: true })).toEqual({
      status: "resolved",
      providerId: "web",
      capabilityId: "create-issue-web",
    })
  })

  it("fails closed when fallback is disabled, the surface mismatches, or service is absent", () => {
    registerExternalServices("builtin", [service("never")])
    registerExternalCapabilities("builtin", "github", "web", [
      capability("web", "create-issue-web", "github.issue.create"),
    ])
    expect(
      resolveCapabilityRoute({
        pluginId: "builtin",
        serviceId: "github",
        operationId: "github.issue.create",
        surface: "chat",
        browserFallbackConfirmed: true,
      })
    ).toEqual({ status: "unavailable", reason: "fallback-disabled" })
    expect(
      resolveCapabilityRoute({
        pluginId: "builtin",
        serviceId: "github",
        operationId: "github.issue.create",
        surface: "workflow",
        browserFallbackConfirmed: true,
      })
    ).toEqual({ status: "unavailable", reason: "no-provider" })
    expect(
      resolveCapabilityRoute({
        pluginId: "missing",
        serviceId: "github",
        operationId: "github.issue.create",
        surface: "chat",
        browserFallbackConfirmed: false,
      })
    ).toEqual({ status: "unavailable", reason: "service-not-found" })
  })
})

describe("reviewed discovery routing", () => {
  it("advises only equivalent reads, excludes pending providers and isolates session history", async () => {
    const make = (id: string, priority: number) => ({
      id,
      kind: "mcp" as const,
      contributionId: id,
      priority,
      surfaces: ["chat" as const],
    })
    registerExternalServices("builtin", [
      {
        ...service(),
        providers: [
          make("a", 90),
          make("b", 80),
          { ...make("c", 120), availability: "vendor-pending" },
        ],
      },
    ])
    const servers = ["a", "b", "c"].map((name) => {
      // Cached tools are available before a live discovery fills the capability catalog.
      return {
        name,
        managedBy: {
          pluginId: "builtin",
          serviceId: "github",
          providerId: name,
          contributionId: name,
          sourceVersion: "1",
          specFingerprint: name,
        },
        toolRiskRules: [
          { pattern: "query", operationId: "search", risk: "read" as const },
          { pattern: "update", operationId: "search", risk: "write" as const },
        ],
      }
    })
    const tools = [{ name: "query" }, { name: "update" }, { name: "unknown" }]
    let now = 1000
    const gateway = new McpRuntimeGateway({ now: () => now })
    const select = (session: string) =>
      gateway.projectCachedTools(servers, { a: tools, b: tools, c: tools }, session)
    expect((await select("first")).a![0]).toMatchObject({
      reviewedRead: { preferred: true, quality: 0 },
    })
    const report = (server: string, error: string) =>
      gateway.recordExternalMetric({
        type: "mcp_metrics",
        ts: Date.now(),
        sessionId: "first",
        server,
        toolName: "query",
        event: "tool_error",
        error,
      })
    for (let i = 0; i < 4; i++) {
      report("a", "HTTP 503")
      report("b", "aborted HTTP 503")
      report("b", "invalid argument 500")
    }
    expect(gateway.getMetricsSnapshot().toolCalls).toBe(12)
    for (let i = 0; i < 4; i++) report("b", "timeout")
    expect(gateway.getMetricsSnapshot()).toMatchObject({ toolCalls: 16, timeouts: 4 })
    const ranked = await select("first")
    expect(ranked.a![0]).toMatchObject({ reviewedRead: { preferred: false, quality: -1 } })
    expect(ranked.b![0]).toMatchObject({ reviewedRead: { preferred: true, quality: 0 } })
    expect(ranked.c).toEqual(tools)
    const unrelatedGateway = new McpRuntimeGateway()
    const separate = await unrelatedGateway.projectCachedTools(
      servers,
      { a: tools, b: tools },
      "first"
    )
    expect(separate.a![0]).toMatchObject({ reviewedRead: { preferred: true, quality: 0 } })
    expect(ranked.a!.slice(1)).toEqual(tools.slice(1))
    expect((await select("other")).a![0]).toMatchObject({
      reviewedRead: { preferred: true, quality: 0 },
    })
    now += 300_001
    expect((await select("first")).a![0]).toMatchObject({
      reviewedRead: { preferred: true, quality: 0 },
    })
    servers[1]!.toolRiskRules[0]!.pattern = "*"
    expect((await select("other")).a).toEqual(tools)
  })

  it("keeps business semantics specific to the known API and separates accepted jobs and valid empty results", () => {
    const classify = (
      status: number,
      value: unknown,
      url = "https://open.feishu.cn/open-apis/calendar/v4/calendars"
    ) => classifyIntegrationResponse(new URL(url), status, value)
    expect(classify(200, { code: 10003 })).toBe("upstream_failed")
    expect(classify(200, { code: 0, data: { items: [] } })).toBe("empty")
    expect(classify(200, { code: 10003 }, "https://other.test/items")).toBe("success")
    const slack = "https://slack.com/api/conversations.list"
    const invalid = { ok: false, error: "invalid_arguments" }
    expect(classify(200, invalid, slack)).toBe("rejected")
    expect(classify(200, invalid, "https://other.test/api/conversations.list")).toBe("success")
    expect(classify(200, { ok: false, error: "internal_error" }, slack)).toBe("upstream_failed")
    expect(classify(503, invalid, slack)).toBe("upstream_failed")
    expect(classify(202, {})).toBe("pending")
    expect(classify(204, "")).toBe("empty")
    expect(classify(429, {})).toBe("upstream_failed")
    expect(classify(400, {})).toBe("rejected")
  })
})
