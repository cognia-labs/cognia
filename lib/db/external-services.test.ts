/** @jest-environment jsdom */

import { setupDbTestFixture } from "./test-fixture"

import { getDb } from "./schema"
import {
  getOpenApiImport,
  getServiceConnection,
  invalidateCapabilityGrants,
  listCapabilityGrants,
  listConsumerGrants,
  listServiceConnections,
  putCapabilityGrant,
  putOpenApiImport,
  putServiceConnection,
  removePluginExternalServiceState,
  resumePluginServiceConnections,
  suspendPluginServiceConnections,
  updateServiceConnectionStatus,
} from "./external-services"
import type {
  CapabilityGrant,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"

jest.setTimeout(30_000)

const connection = (overrides: Partial<ServiceConnection> = {}): ServiceConnection => ({
  id: "connection-1",
  pluginId: "plugin-1",
  serviceId: "figma",
  providerId: "desktop-mcp",
  runtimeTargetId: "local",
  status: "connected",
  providerFingerprint: "fingerprint-1",
  providerRef: { kind: "mcp", serverId: "server-1" },
  enabledSurfaces: ["chat", "workflow"],
  createdAt: "2026-08-23T00:00:00.000Z",
  updatedAt: "2026-08-23T00:00:00.000Z",
  ...overrides,
})

const grant = (overrides: Partial<CapabilityGrant> = {}): CapabilityGrant => ({
  id: "grant-1",
  connectionId: "connection-1",
  providerFingerprint: "fingerprint-1",
  operationPatterns: ["figma.read_*"],
  createdAt: "2026-08-23T00:00:00.000Z",
  updatedAt: "2026-08-23T00:00:00.000Z",
  ...overrides,
})

describe("external service persistence", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("includes unprojected integration accounts in terminal plugin cleanup", async () => {
    await getDb().integrationAccounts.put({
      id: "unprojected",
      pluginId: "plugin-1",
      integrationId: "items",
      providerId: "vendor",
      authSessionId: "unused",
      connectionId: "shared",
      remoteAccountId: "remote",
      label: "Account",
      enabled: true,
      health: "unknown",
      createdAt: "",
      updatedAt: "",
    })
    expect((await removePluginExternalServiceState("plugin-1")).integrationAccountIds).toEqual([
      "unprojected",
    ])
  })

  it("persists connections and restores the pre-suspend state", async () => {
    await putServiceConnection(connection())
    expect(await suspendPluginServiceConnections("plugin-1")).toBe(1)
    expect((await listServiceConnections({ pluginId: "plugin-1" }))[0]).toMatchObject({
      status: "suspended",
      suspendedFromStatus: "connected",
    })
    expect(await resumePluginServiceConnections("plugin-1")).toBe(1)
    expect((await listServiceConnections({ pluginId: "plugin-1" }))[0].status).toBe("connected")
  })

  it("resumes only provider-owned suspensions and keeps manual pause until explicit resume", async () => {
    await putServiceConnection(connection())
    await putServiceConnection(connection({ id: "sibling", status: "needs-auth" }))
    await updateServiceConnectionStatus("connection-1", "suspended")
    expect(await suspendPluginServiceConnections("plugin-1")).toBe(1)
    expect(await resumePluginServiceConnections("plugin-1")).toBe(1)
    expect(await getServiceConnection("sibling")).toMatchObject({ status: "needs-auth" })
    expect(await getServiceConnection("connection-1")).toMatchObject({
      status: "suspended",
      suspendedBy: "user",
      suspendedFromStatus: "connected",
    })
    await updateServiceConnectionStatus("connection-1", "resume")
    expect(await getServiceConnection("connection-1")).toMatchObject({ status: "connected" })
  })

  it("cannot wake a manually paused provider before its owning plugin reactivates", async () => {
    await putServiceConnection(connection())
    await updateServiceConnectionStatus("connection-1", "suspended")
    await suspendPluginServiceConnections("plugin-1")
    expect((await getServiceConnection("connection-1"))?.suspendedBy).toBe("both")
    await updateServiceConnectionStatus("connection-1", "resume")
    expect(await getServiceConnection("connection-1")).toMatchObject({
      status: "suspended",
      suspendedBy: "plugin",
    })
    expect(await resumePluginServiceConnections("plugin-1")).toBe(1)
    expect((await getServiceConnection("connection-1"))?.status).toBe("connected")
  })

  it("preserves manual pause through managed MCP disable, upgrade and explicit resume", async () => {
    const { reconcilePluginExternalServiceConnections, suspendPluginExternalServices } =
      await import("@/lib/external-services/lifecycle")
    const manifest = (version: string) => ({
      id: "plugin-1",
      name: "Test",
      version,
      description: "Local fixture",
      type: "frontend" as const,
      capabilities: [],
      mcpServerPresets: [
        {
          id: "test",
          name: "Desktop",
          transport: "http" as const,
          config: { url: "http://127.0.0.1:3845/mcp" },
        },
      ],
      services: [
        {
          id: "figma",
          label: "Figma",
          fallbackPolicy: "never" as const,
          providers: [
            {
              id: "desktop",
              kind: "mcp" as const,
              contributionId: "test",
              priority: 1,
              surfaces: ["chat" as const],
            },
          ],
        },
      ],
    })
    const id = "plugin:plugin-1:figma:desktop:account"
    await reconcilePluginExternalServiceConnections("plugin-1", manifest("1.0.0"))
    await updateServiceConnectionStatus(id, "connected")
    await updateServiceConnectionStatus(id, "suspended")
    await suspendPluginExternalServices("plugin-1")
    await reconcilePluginExternalServiceConnections("plugin-1", manifest("1.0.0"))
    expect(await getServiceConnection(id)).toMatchObject({
      status: "suspended",
      suspendedFromStatus: "connected",
    })
    await suspendPluginExternalServices("plugin-1")
    await reconcilePluginExternalServiceConnections("plugin-1", manifest("2.0.0"))
    expect(await getServiceConnection(id)).toMatchObject({
      status: "suspended",
      suspendedFromStatus: "pending",
    })
    await updateServiceConnectionStatus(id, "resume")
    expect((await getServiceConnection(id))?.status).toBe("pending")
    expect(await getDb().mcpServers.count()).toBe(1)
  })

  it("keeps a manual pause when a provider reports a new status or reprojects its account", async () => {
    const row = connection({ providerRef: { kind: "integration", accountId: "account" } })
    await putServiceConnection(row)
    await updateServiceConnectionStatus(row.id, "suspended")
    await updateServiceConnectionStatus(row.id, "degraded")
    expect(await getServiceConnection(row.id)).toMatchObject({
      status: "suspended",
      suspendedFromStatus: "degraded",
    })
    await putServiceConnection({ ...row, status: "needs-auth" })
    expect(await getServiceConnection(row.id)).toMatchObject({
      status: "suspended",
      suspendedFromStatus: "needs-auth",
    })
    await updateServiceConnectionStatus(row.id, "resume")
    expect(await getServiceConnection(row.id)).toMatchObject({ status: "needs-auth" })
  })

  it("does not treat an account disabled before plugin shutdown as a user pause", async () => {
    const row = connection({
      status: "suspended",
      providerRef: { kind: "integration", accountId: "account" },
    })
    await putServiceConnection(row)
    await suspendPluginServiceConnections(row.pluginId!)
    await resumePluginServiceConnections(row.pluginId!)
    expect(await getServiceConnection(row.id)).toEqual(row)
    expect((await putServiceConnection({ ...row, status: "connected" })).status).toBe("connected")
  })

  it("keeps an integration account disabled when the plugin returns", async () => {
    const row = connection({ providerRef: { kind: "integration", accountId: "account" } })
    await putServiceConnection(row)
    await suspendPluginServiceConnections(row.pluginId!)
    await putServiceConnection({ ...row, status: "suspended" })
    await resumePluginServiceConnections(row.pluginId!)
    expect((await getServiceConnection(row.id))?.status).toBe("suspended")
    expect((await putServiceConnection({ ...row, status: "connected" })).status).toBe("connected")
  })

  it("leaves an account disabled when its user pause is removed", async () => {
    const row = connection({ providerRef: { kind: "integration", accountId: "account" } })
    await putServiceConnection(row)
    await updateServiceConnectionStatus(row.id, "suspended")
    await putServiceConnection({ ...row, status: "suspended" })
    expect((await updateServiceConnectionStatus(row.id, "resume")).status).toBe("suspended")
    expect((await updateServiceConnectionStatus(row.id, "resume")).status).toBe("suspended")
    expect((await putServiceConnection(row)).status).toBe("connected")
  })

  it("reports the effective state when browser readiness completes after a manual pause", async () => {
    const { validateBrowserSiteReadiness } =
      await import("@/lib/external-services/providers/browser")
    const row = connection({
      providerRef: {
        kind: "browser",
        profileId: "profile",
        workspaceId: "workspace",
        allowedDomains: ["example.com"],
        allowDownloads: false,
        allowUploads: false,
      },
    })
    await putServiceConnection(row)
    await updateServiceConnectionStatus(row.id, "suspended")
    const result = await validateBrowserSiteReadiness(row.id, "ready")
    expect(result).toMatchObject({
      status: "suspended",
      suspendedFromStatus: "connected",
      providerRef: { readinessFingerprint: "ready" },
    })
    expect(result).toEqual(await getServiceConnection(row.id))
  })

  it("keeps a legacy MCP pause across startup without inferring permission to resume", async () => {
    const legacy = connection({ status: "suspended", suspendedFromStatus: "pending" })
    await getDb().serviceConnections.put(legacy)
    expect(await resumePluginServiceConnections("plugin-1")).toBe(0)
    expect(await getServiceConnection(legacy.id)).toEqual(legacy)
  })

  it("does not lose manual pause intent when plugin teardown races the click", async () => {
    const row = connection()
    await putServiceConnection(row)
    await Promise.all([
      updateServiceConnectionStatus(row.id, "suspended"),
      suspendPluginServiceConnections("plugin-1"),
    ])
    await resumePluginServiceConnections("plugin-1")
    expect(await getServiceConnection(row.id)).toMatchObject({
      status: "suspended",
      suspendedFromStatus: "connected",
    })
  })

  it("rejects stale fingerprints and filters expired grants", async () => {
    await putServiceConnection(connection())
    await expect(putCapabilityGrant(grant({ providerFingerprint: "stale" }))).rejects.toThrow(
      /fingerprint/
    )
    await putCapabilityGrant(grant())
    await putCapabilityGrant(grant({ id: "expired", expiresAt: "2026-01-01T00:00:00.000Z" }))
    expect(await listCapabilityGrants("connection-1", { now: "2026-08-23T00:00:00.000Z" })).toEqual(
      [expect.objectContaining({ id: "grant-1" })]
    )
    expect(await invalidateCapabilityGrants("connection-1", "fingerprint-2")).toBe(2)
  })

  it("queries consumer grants by connection and consumer, excluding expired grants", async () => {
    await putServiceConnection(connection())
    await putServiceConnection(connection({ id: "connection-2" }))
    for (const entry of [
      grant({ consumerPluginId: "consumer", connectionRevision: 2 }),
      grant({ id: "other", consumerPluginId: "other" }),
      grant({ id: "legacy" }),
      grant({ id: "other-connection", connectionId: "connection-2", consumerPluginId: "consumer" }),
      grant({ id: "expired", consumerPluginId: "consumer", expiresAt: "2000-01-01T00:00:00Z" }),
    ])
      await putCapabilityGrant(entry)
    expect(await listConsumerGrants("connection-1", "consumer")).toEqual([
      expect.objectContaining({ id: "grant-1", connectionRevision: 2 }),
    ])
  })

  it.each(["", " ", 42, null])("rejects invalid consumerPluginId %s", async (consumerPluginId) => {
    await putServiceConnection(connection())
    await expect(putCapabilityGrant(grant({ consumerPluginId } as never))).rejects.toThrow(
      "consumerPluginId"
    )
  })

  it.each([0, -1, 1.5, NaN, Infinity, "2", null])(
    "rejects invalid connectionRevision %s",
    async (connectionRevision) => {
      await putServiceConnection(connection())
      await expect(putCapabilityGrant(grant({ connectionRevision } as never))).rejects.toThrow(
        "connectionRevision"
      )
    }
  )

  it("persists reviewed OpenAPI imports and atomically removes plugin control-plane state", async () => {
    await putServiceConnection(connection())
    await putCapabilityGrant(grant())
    await getDb().mcpCapabilityCache.put({
      id: "cache-1",
      serverId: "server-1",
      fingerprint: "fp",
      tools: [],
      resources: [],
      prompts: [],
      expiresAt: Date.now() + 1000,
      updatedAt: Date.now(),
    })
    await putOpenApiImport({
      id: "openapi-1",
      pluginId: "plugin-1",
      serviceId: "figma",
      providerId: "rest",
      label: "Figma REST",
      sourceKind: "plugin",
      document: '{"openapi":"3.1.0"}',
      documentFingerprint: "spec-fp",
      approvedOrigins: ["https://api.figma.com"],
      approvedExternalRefOrigins: [],
      trust: "trusted",
      createdAt: "2026-08-23T00:00:00.000Z",
      updatedAt: "2026-08-23T00:00:00.000Z",
    })
    expect(await getOpenApiImport("openapi-1")).toBeDefined()

    await expect(removePluginExternalServiceState("plugin-1")).resolves.toMatchObject({
      connectionIds: ["connection-1"],
      mcpServerIds: ["server-1"],
      openApiImportIds: ["openapi-1"],
    })
    expect(await getDb().serviceConnections.count()).toBe(0)
    expect(await getDb().capabilityGrants.count()).toBe(0)
    expect(await getDb().openApiImports.count()).toBe(0)
    expect(await getDb().mcpCapabilityCache.count()).toBe(0)
  })
})
