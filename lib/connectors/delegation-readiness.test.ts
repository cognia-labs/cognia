import type { McpCapabilityCacheRow, McpServer } from "@cognia/agent-config-types"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type { McpAuditLogRow } from "@cognia/plugin-contract/types/external-bridge/index"

import { deriveAdapterReadinessStatus, evaluateDelegationReadiness } from "./delegation-readiness"

function makeAdapter(overrides: Partial<AdapterInstanceRow> = {}): AdapterInstanceRow {
  return {
    id: "lark-1",
    type: "lark",
    displayName: "Ops Bot",
    enabled: true,
    settings: {},
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as AdapterInstanceRow
}

function makeMcpServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    id: "mcp_gmail",
    name: "gmail",
    displayName: "Gmail",
    schemaVersion: 1,
    revision: 1,
    credentialVersion: 0,
    origin: "manual",
    trust: { state: "trusted" },
    transport: "stdio",
    config: { command: "npx", args: ["-y", "@example/gmail-mcp"] },
    enabled: true,
    appsEnabled: {},
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as McpServer
}

describe("delegation-readiness (F9)", () => {
  it("never classifies an adapter with unknown or starting health as ready", () => {
    const adapterRow = makeAdapter()
    expect(
      deriveAdapterReadinessStatus({
        adapterRow,
        healthState: "unknown",
        reauthRequired: false,
      })
    ).toBe("unknown")
    const now = 1_765_000_000_000
    expect(
      deriveAdapterReadinessStatus({
        adapterRow,
        healthState: "running",
        healthAt: now - 12 * 60 * 60 * 1000,
        now,
        reauthRequired: false,
      })
    ).toBe("unknown")
    expect(
      deriveAdapterReadinessStatus({
        adapterRow,
        healthState: "running",
        healthAt: now - 30_000,
        now,
        reauthRequired: false,
      })
    ).toBe("ready")
    expect(
      deriveAdapterReadinessStatus({
        adapterRow,
        healthState: "starting",
        reauthRequired: false,
      })
    ).toBe("starting")
    expect(
      deriveAdapterReadinessStatus({
        adapterRow,
        healthState: "running",
        reauthRequired: false,
      })
    ).toBe("ready")
    expect(
      deriveAdapterReadinessStatus({
        adapterRow,
        healthState: "running",
        reauthRequired: true,
      })
    ).toBe("reauth_required")
  })

  it("checks target, Lark user credentials, and each enabled MCP server item by item", async () => {
    const now = 1_700_000_000_000
    const gmail = makeMcpServer({
      id: "mcp_gmail",
      name: "gmail",
      displayName: "Gmail",
      config: {
        command: "npx",
        args: ["-y", "gmail-mcp"],
        env: { GMAIL_TOKEN: { secretRef: "mcp/mcp_gmail/env/GMAIL_TOKEN" } },
      } as never,
    })
    const gcal = makeMcpServer({
      id: "mcp_gcal",
      name: "gcal",
      displayName: "Google Calendar",
    })
    const pendingServer = makeMcpServer({
      id: "mcp_pending",
      name: "outlook",
      displayName: "Outlook",
      enabled: false,
      trust: { state: "pending" },
    })

    const gcalCap: McpCapabilityCacheRow = {
      id: "mcp_gcal:fp1",
      serverId: "mcp_gcal",
      fingerprint: "fp1",
      tools: [{ name: "list_events" }, { name: "get_event" }],
      resources: [],
      prompts: [],
      updatedAt: now - 5_000,
      expiresAt: now + 60_000,
    }

    const report = await evaluateDelegationReadiness(
      {
        adapterRow: makeAdapter(),
        adapterHealthState: "running",
        reauthRequired: false,
        targetKind: "team",
        teamId: "team-1",
        availableTeams: [{ id: "team-1", name: "Ops Squad" }],
        skillMode: "inherit",
        mcpServers: [gmail, gcal, pendingServer],
        mcpCapabilities: [gcalCap],
        mcpAuditRows: [],
        now,
      },
      {
        checkVendorCredentials: async () => ({
          status: "reauth_required",
          reason: "vendor_auth_user_reauth",
        }),
        resolveMcpSecrets: async () => {
          throw new Error("missing keyring entry")
        },
      }
    )

    expect(report.adapterStatus).toBe("ready")
    expect(report.ready).toBe(false)

    const byId = new Map(report.items.map((item) => [item.id, item]))
    expect(byId.get("target")).toMatchObject({
      status: "ready",
      reason: "target_team_ready",
    })
    expect(byId.get("credential:lark")).toMatchObject({
      status: "reauth_required",
      reason: "vendor_auth_user_reauth",
    })
    expect(byId.get("mcp:mcp_gmail")).toMatchObject({
      status: "missing",
      reason: "mcp_secret_missing",
    })
    expect(byId.get("mcp:mcp_gcal")).toMatchObject({
      status: "ready",
      reason: "mcp_ready",
      params: { name: "Google Calendar", count: 2 },
    })
    expect(byId.get("mcp:mcp_pending")).toMatchObject({
      status: "disabled",
      reason: "mcp_untrusted",
    })
  })

  it("flags unverified discovery, auth failures, and reports ready only when every check passes", async () => {
    const now = 1_700_000_000_000
    const server = makeMcpServer({ id: "mcp_mail", name: "mail", displayName: "Mail" })
    const failedAudit = {
      id: "aud_1",
      ts: now - 1_000,
      tool: "mail.list",
      allowed: false,
      direction: "outbound",
      serverId: "mcp_mail",
      phase: "call",
      errorCode: "401_unauthorized",
    } as McpAuditLogRow

    const failing = await evaluateDelegationReadiness(
      {
        adapterRow: makeAdapter({ type: "telegram" as never }),
        adapterHealthState: "running",
        reauthRequired: false,
        targetKind: "direct",
        directModelReady: true,
        skillMode: "all",
        mcpServers: [server],
        mcpCapabilities: [],
        mcpAuditRows: [failedAudit],
        now,
      },
      {}
    )
    expect(failing.ready).toBe(false)
    expect(failing.items.find((i) => i.id === "mcp:mcp_mail")).toMatchObject({
      status: "reauth_required",
      reason: "mcp_reauth_required",
    })

    const healthy = await evaluateDelegationReadiness(
      {
        adapterRow: makeAdapter({ type: "telegram" as never }),
        adapterHealthState: "running",
        reauthRequired: false,
        targetKind: "direct",
        directModelReady: true,
        skillMode: "all",
        mcpServers: [server],
        mcpCapabilities: [
          {
            id: "mcp_mail:fp2",
            serverId: "mcp_mail",
            fingerprint: "fp2",
            tools: [{ name: "list_messages" }],
            resources: [],
            prompts: [],
            updatedAt: now - 500,
            expiresAt: now + 60_000,
          },
        ],
        mcpAuditRows: [failedAudit],
        now,
      },
      {}
    )
    expect(healthy.ready).toBe(true)
    expect(healthy.items.find((i) => i.id === "mcp:mcp_mail")).toMatchObject({
      status: "ready",
      reason: "mcp_ready",
    })
  })

  // D09
  it("is not ready while nobody could say whether messages are stalled", async () => {
    const readiness = (recoveryRead: boolean) =>
      evaluateDelegationReadiness(
        {
          adapterRow: makeAdapter({ type: "telegram" as never }),
          adapterHealthState: "running",
          reauthRequired: false,
          recoveryJobCount: 0,
          recoveryRead,
          targetKind: "direct",
          directModelReady: true,
          skillMode: "all",
          mcpServers: [],
          mcpCapabilities: [],
          mcpAuditRows: [],
          now: 1,
        },
        {}
      )
    expect((await readiness(true)).ready).toBe(true)
    expect((await readiness(false)).ready).toBe(false)
  })

  it.each([
    [{ modelOverride: "work" }, "work"],
    [{ modelOverride: "gpt-5", providerOverride: "openai" }, "openai · gpt-5"],
    [{ providerOverride: "openai" }, "default"],
    [{}, "anthropic · claude"],
  ])("names the pair a direct answer runs on: %j", async (own, model) => {
    const readiness = await evaluateDelegationReadiness(
      {
        adapterRow: makeAdapter({ defaultProvider: "anthropic", defaultModel: "claude" }),
        adapterHealthState: "running",
        reauthRequired: false,
        targetKind: "direct",
        directModelReady: true,
        skillMode: "all",
        mcpServers: [],
        mcpCapabilities: [],
        mcpAuditRows: [],
        now: 1,
        ...own,
      },
      {}
    )
    expect(readiness.items.find((item) => item.id === "target")).toMatchObject({
      reason: "target_direct_ready",
      params: { model },
    })
  })

  it("reports a direct answer missing while its provider cannot run, even with a model named", async () => {
    const readiness = await evaluateDelegationReadiness(
      {
        adapterRow: makeAdapter({ defaultProvider: "openai", defaultModel: "gpt-5" }),
        adapterHealthState: "running",
        reauthRequired: false,
        targetKind: "direct",
        directModelReady: false,
        skillMode: "all",
        mcpServers: [],
        mcpCapabilities: [],
        mcpAuditRows: [],
        now: 1,
      },
      {}
    )
    expect(readiness.items.find((item) => item.id === "target")).toMatchObject({
      status: "missing",
      reason: "target_direct_missing_model",
    })
  })
})
