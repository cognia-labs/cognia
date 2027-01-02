/** @jest-environment jsdom */
/**
 * Managed MCP servers over a plugin's whole life, against the real tables:
 * what an upgrade retires, keeps and narrows, and what a pause takes out of
 * other apps.
 */

jest.mock("@/lib/mcp/sync-coordinator", () => ({ scheduleMcpSyncDrain: jest.fn() }))

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginServiceDef } from "@cognia/plugin-contract/types/plugin/plugin-service"
import {
  getServiceConnection,
  listCapabilityGrants,
  managedMcpConnectionId,
  putCapabilityGrant,
  updateServiceConnectionStatus,
} from "@/lib/db/external-services"
import {
  createMcpServer,
  deleteMcpServer,
  getMcpServer,
  listEnabledMcpServers,
  listMcpServers,
  listMcpServersByPlugin,
  McpLocalNetworkApprovalRequired,
  reviewMcpServer,
  updateMcpServer,
} from "@/lib/db/mcp-servers"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  __resetExternalServiceCatalogForTesting,
  listExternalCapabilities,
  registerExternalServices,
} from "@/lib/external-services/catalog"
import { recordMcpCapabilities } from "@/lib/mcp/runtime-gateway"
import {
  hasPluginExternalServices,
  purgePluginExternalServices,
  reconcilePluginExternalServiceConnections,
  suspendPluginExternalServices,
} from "./lifecycle"

const PLUGIN = "design-plugin"
const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterEach(__resetExternalServiceCatalogForTesting)
afterAll(fixture.dispose)

type Provider = PluginServiceDef["providers"][number]

const provider = (id: string, overrides: Partial<Provider> = {}): Provider => ({
  id,
  kind: "mcp",
  contributionId: `design-${id}`,
  priority: 10,
  surfaces: ["chat", "workflow"],
  ...overrides,
})

function manifest(
  providers: Provider[],
  overrides: { version?: string; denied?: string[]; url?: string } = {}
): PluginManifest {
  return {
    id: PLUGIN,
    name: "Design",
    version: overrides.version ?? "1.0.0",
    type: "frontend",
    description: "Managed MCP fixture",
    capabilities: [],
    services: [{ id: "design", label: "Design", fallbackPolicy: "never", providers }],
    mcpServerPresets: providers.map((entry) => ({
      id: entry.contributionId,
      name: `Design ${entry.id}`,
      transport: "http",
      config: { url: overrides.url ?? `https://${entry.id}.example.test/mcp` },
      ...(overrides.denied ? { defaultDisallowedTools: overrides.denied } : {}),
    })),
  }
}

/** What the plugin manager does on enable: register the services, then reconcile. */
async function enable(next: PluginManifest): Promise<number> {
  __resetExternalServiceCatalogForTesting()
  registerExternalServices(PLUGIN, next.services ?? [])
  return reconcilePluginExternalServiceConnections(PLUGIN, next)
}

const connectionId = (providerId: string) => managedMcpConnectionId(PLUGIN, "design", providerId)

async function serverOf(providerId: string) {
  return (await listMcpServersByPlugin(PLUGIN)).find(
    (server) => server.managedBy?.providerId === providerId
  )
}

async function use(providerId: string) {
  const server = (await serverOf(providerId))!
  await reviewMcpServer(server.id, true)
  await updateMcpServer(server.id, { enabled: true, appsEnabled: { "claude-code": true } })
  return (await getMcpServer(server.id))!
}

const selectable = async () => (await listEnabledMcpServers()).map(({ name }) => name).sort()
const syncJob = async () => getDb().mcpSyncJobs.get("claude-code")
async function settleSync() {
  await getDb().mcpSyncJobs.clear()
}

describe("an upgrade that drops a managed service (M02)", () => {
  it("retires the server with its connection, grants and external entries", async () => {
    await enable(manifest([provider("cloud"), provider("desktop")]))
    const desktop = await use("desktop")
    await use("cloud")
    await putCapabilityGrant({
      id: "grant",
      connectionId: connectionId("desktop"),
      providerFingerprint: desktop.managedBy!.specFingerprint,
      operationPatterns: ["*"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    await suspendPluginExternalServices(PLUGIN)
    await settleSync()

    await enable(manifest([provider("cloud")], { version: "2.0.0" }))

    expect(await serverOf("desktop")).toBeUndefined()
    expect(await getServiceConnection(connectionId("desktop"))).toBeUndefined()
    expect(await listCapabilityGrants(connectionId("desktop"))).toEqual([])
    expect(await selectable()).toEqual([])
    // A restart enables the same version again.
    await enable(manifest([provider("cloud")], { version: "2.0.0" }))
    expect((await listMcpServersByPlugin(PLUGIN)).map((s) => s.managedBy?.providerId)).toEqual([
      "cloud",
    ])
  })

  it("retires every managed server when the package stops offering services", async () => {
    await enable(manifest([provider("desktop")]))
    await use("desktop")
    await settleSync()
    await enable({ ...manifest([]), version: "2.0.0", services: [], mcpServerPresets: [] })
    expect(await listMcpServersByPlugin(PLUGIN)).toEqual([])
    expect((await syncJob())?.tombstones).toEqual([`${PLUGIN}-design-desktop`])
  })

  it("keeps servers the user created, including a copy of the dropped preset", async () => {
    await enable(manifest([provider("desktop")]))
    await createMcpServer({
      name: "design-desktop",
      transport: "http",
      config: { url: "https://desktop.example.test/mcp" },
      origin: "preset",
      enabled: true,
      trust: { state: "trusted" },
    })
    await enable({ ...manifest([]), version: "2.0.0", services: [], mcpServerPresets: [] })
    expect(await selectable()).toEqual(["design-desktop"])
  })
})

describe("a service its vendor has not opened (M03)", () => {
  it("is not selectable however the server row was reviewed", async () => {
    await enable(manifest([provider("remote", { availability: "vendor-pending" })]))
    await use("remote")
    expect(await getServiceConnection(connectionId("remote"))).toMatchObject({ status: "blocked" })
    expect(await selectable()).toEqual([])
    expect(await syncJob()).not.toMatchObject({ tombstones: [`${PLUGIN}-design-remote`] })
  })

  it("closes a service in use and asks for a review when the vendor opens it", async () => {
    await enable(manifest([provider("remote")]))
    await use("remote")
    expect(await selectable()).toHaveLength(1)
    await settleSync()

    const pending = [provider("remote", { availability: "vendor-pending" })]
    await enable(manifest(pending))
    expect(await selectable()).toEqual([])
    expect((await syncJob())?.tombstones).toEqual([`${PLUGIN}-design-remote`])

    await enable(manifest([provider("remote")], { version: "2.0.0" }))
    expect(await getServiceConnection(connectionId("remote"))).toMatchObject({ status: "pending" })
    expect(await serverOf("remote")).toMatchObject({ enabled: false, trust: { state: "pending" } })
  })
})

describe("pausing a service (M05)", () => {
  it.each([
    {
      name: "by the user",
      pause: () => updateServiceConnectionStatus(connectionId("desktop"), "suspended"),
      resume: () => updateServiceConnectionStatus(connectionId("desktop"), "resume"),
    },
    {
      name: "by turning the plugin off",
      pause: () => suspendPluginExternalServices(PLUGIN),
      resume: () => enable(manifest([provider("desktop")])),
    },
  ])("withdraws its entry from other apps and writes it back: $name", async ({ pause, resume }) => {
    await enable(manifest([provider("desktop")]))
    const { name } = await use("desktop")
    await settleSync()

    await pause()
    expect(await selectable()).toEqual([])
    expect(await syncJob()).toMatchObject({ status: "pending", tombstones: [name] })

    await resume()
    expect(await selectable()).toEqual([name])
    expect(await syncJob()).toMatchObject({ status: "pending", tombstones: [] })
  })

  it("leaves an entry of the same name alone that Cognia never wrote", async () => {
    await enable(manifest([provider("desktop")]))
    const server = (await serverOf("desktop"))!
    await updateMcpServer(server.id, { appsEnabled: { "claude-code": true } })
    await settleSync()
    await updateServiceConnectionStatus(connectionId("desktop"), "suspended")
    expect((await syncJob())?.tombstones ?? []).toEqual([])
  })

  it("stays paused over a plugin restart, and uninstalling withdraws the entry", async () => {
    await enable(manifest([provider("desktop")]))
    const { name } = await use("desktop")
    await updateServiceConnectionStatus(connectionId("desktop"), "suspended")
    await suspendPluginExternalServices(PLUGIN)
    await enable(manifest([provider("desktop")]))
    expect(await selectable()).toEqual([])

    await updateServiceConnectionStatus(connectionId("desktop"), "resume")
    await settleSync()
    await purgePluginExternalServices(PLUGIN)
    expect(await listMcpServers()).toEqual([])
    expect((await syncJob())?.tombstones).toEqual([name])
  })
})

describe("an update that drops every service (M02)", () => {
  it("is still brought in line with its manifest, until nothing is left", async () => {
    await enable(manifest([provider("desktop")]))
    const empty = { ...manifest([]), services: [] }
    expect(await hasPluginExternalServices(PLUGIN, empty)).toBe(true)
    await enable(empty)
    expect(await listMcpServers()).toEqual([])
    expect(await getServiceConnection(connectionId("desktop"))).toBeUndefined()
    expect(await hasPluginExternalServices(PLUGIN, empty)).toBe(false)
  })
})

describe("deleting a managed server (M09)", () => {
  it("takes its connection along and the service can be set up again", async () => {
    const current = manifest([provider("desktop")])
    await enable(current)
    const first = await use("desktop")
    await deleteMcpServer(first.id)
    expect(await getServiceConnection(connectionId("desktop"))).toBeUndefined()

    await reconcilePluginExternalServiceConnections(PLUGIN, current)
    const rebuilt = (await serverOf("desktop"))!
    expect(rebuilt).toMatchObject({ enabled: false, trust: { state: "pending" } })
    expect(await getServiceConnection(connectionId("desktop"))).toMatchObject({
      status: "pending",
      providerRef: { kind: "mcp", serverId: rebuilt.id },
    })
  })

  it("repairs a connection an older version left without its server", async () => {
    const current = manifest([provider("desktop")])
    await enable(current)
    await use("desktop")
    await getDb().mcpServers.clear()
    await enable(current)
    const rebuilt = (await serverOf("desktop"))!
    expect(await getServiceConnection(connectionId("desktop"))).toMatchObject({
      providerRef: { kind: "mcp", serverId: rebuilt.id },
      status: "pending",
    })
  })
})

describe("an upgrade that changes what a service may do (M10)", () => {
  const narrowed = (denied: string[], version = "2.0.0") =>
    manifest([provider("desktop", { surfaces: ["chat"] })], { version, denied })

  it("narrows surfaces, adds new default restrictions and reopens the review", async () => {
    await enable(manifest([provider("desktop")], { denied: ["old_default"] }))
    const before = await use("desktop")
    // The user allowed one default again and took another tool away.
    await updateMcpServer(before.id, { disallowedTools: ["my_choice"] })
    await reviewMcpServer(before.id, true)

    await enable(narrowed(["old_default", "new_default"]))

    expect(await serverOf("desktop")).toMatchObject({
      enabled: false,
      trust: { state: "pending" },
      disallowedTools: ["my_choice", "new_default"],
      managedBy: {
        sourceVersion: "2.0.0",
        declaration: { surfaces: ["chat"], disallowedTools: ["old_default", "new_default"] },
      },
    })
    expect(await getServiceConnection(connectionId("desktop"))).toMatchObject({
      status: "pending",
      enabledSurfaces: ["chat"],
    })
  })

  it("keeps a surface off that the user switched off, and opens a new one", async () => {
    await enable(manifest([provider("desktop")]))
    await getDb().serviceConnections.update(connectionId("desktop"), { enabledSurfaces: ["chat"] })
    await enable(
      manifest([provider("desktop", { surfaces: ["chat", "workflow", "inbox"] })], {
        version: "2.0.0",
      })
    )
    expect(await getServiceConnection(connectionId("desktop"))).toMatchObject({
      enabledSurfaces: ["chat", "inbox"],
    })
    expect(await serverOf("desktop")).toMatchObject({ trust: { state: "pending" } })
  })

  it("applies new restrictions to a row that predates the record, without loosening it", async () => {
    await enable(manifest([provider("desktop")]))
    const server = (await serverOf("desktop"))!
    const { declaration: _declaration, ...managedBy } = server.managedBy!
    await getDb().mcpServers.update(server.id, { managedBy, disallowedTools: ["my_choice"] })

    await enable(manifest([provider("desktop")], { denied: ["new_default"] }))
    expect((await serverOf("desktop"))?.disallowedTools).toEqual(["my_choice", "new_default"])
    // Recorded now, so allowing it again is the user's choice and stays.
    await updateMcpServer(server.id, { disallowedTools: ["my_choice"] })
    await enable(manifest([provider("desktop")], { denied: ["new_default"] }))
    expect((await serverOf("desktop"))?.disallowedTools).toEqual(["my_choice"])
  })

  it("changes nothing when the same version is enabled again", async () => {
    await enable(manifest([provider("desktop")]))
    const before = await use("desktop")
    await suspendPluginExternalServices(PLUGIN)
    await enable(manifest([provider("desktop")]))
    expect(await getMcpServer(before.id)).toEqual(before)
  })
})

describe("a service on this computer (M01)", () => {
  const local = (version?: string, url = "http://127.0.0.1:3845/mcp") =>
    manifest([provider("desktop")], { version, url })

  it("is trusted only together with leave to reach the named address", async () => {
    await enable(local())
    const { id } = (await serverOf("desktop"))!
    await expect(reviewMcpServer(id, true)).rejects.toMatchObject({
      name: "McpLocalNetworkApprovalRequired",
      host: "127.0.0.1:3845",
    })
    await expect(reviewMcpServer(id, true)).rejects.toBeInstanceOf(McpLocalNetworkApprovalRequired)
    expect((await getMcpServer(id))?.trust?.state).toBe("pending")

    await reviewMcpServer(id, true, { allowLocalNetwork: true })
    expect(await getMcpServer(id)).toMatchObject({
      trust: { state: "trusted" },
      config: { url: "http://127.0.0.1:3845/mcp", allowPrivateNetwork: true },
    })
  })

  it("keeps the leave over an upgrade, until the package moves the server", async () => {
    await enable(local())
    const { id } = (await serverOf("desktop"))!
    await reviewMcpServer(id, true, { allowLocalNetwork: true })

    await enable(local("2.0.0"))
    expect(await getMcpServer(id)).toMatchObject({
      trust: { state: "pending" },
      config: { allowPrivateNetwork: true },
    })
    await enable(local("3.0.0", "http://192.168.0.9:3845/mcp"))
    const moved = (await getMcpServer(id))!
    expect(moved.config).toEqual({ url: "http://192.168.0.9:3845/mcp" })
    await expect(reviewMcpServer(id, true)).rejects.toMatchObject({ host: "192.168.0.9:3845" })
  })
})

it("shows a service's last discovery again after its plugin was off (M08)", async () => {
  const current = manifest([provider("desktop")])
  await enable(current)
  const server = await use("desktop")
  const tools = [{ name: "read_design" }]
  expect(await recordMcpCapabilities(server, { tools, resources: [], prompts: [] })).toBe(true)
  expect(listExternalCapabilities({ pluginId: PLUGIN })).toHaveLength(1)

  await suspendPluginExternalServices(PLUGIN)
  await enable(current)
  expect(listExternalCapabilities({ pluginId: PLUGIN })).toMatchObject([
    { capabilityId: "read_design" },
  ])
})
