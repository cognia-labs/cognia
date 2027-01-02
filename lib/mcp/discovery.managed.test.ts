/**
 * Tests of a managed server against the real tables: nothing is sent while its
 * service is off, and one test feeds every place that lists its tools.
 */

const requestResult = jest.fn()
jest.mock("@/lib/ai/agent/execution/sidecar-feature-client", () => ({
  defaultClient: { requestResult: (...args: unknown[]) => requestResult(...args) },
}))
jest.mock("@/lib/mcp/sync-coordinator", () => ({ scheduleMcpSyncDrain: jest.fn() }))

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  managedMcpConnectionId,
  suspendPluginServiceConnections,
  updateServiceConnectionStatus,
} from "@/lib/db/external-services"
import {
  createMcpServer,
  deleteMcpServer,
  getMcpServer,
  listMcpServersByPlugin,
  loadMcpServerToolNames,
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
import { reconcilePluginExternalServiceConnections } from "@/lib/external-services/lifecycle"
import { testMcpServer } from "./discovery"

const PLUGIN = "design-plugin"
const connectionId = managedMcpConnectionId(PLUGIN, "design", "desktop")
const services: NonNullable<PluginManifest["services"]> = [
  {
    id: "design",
    label: "Design",
    fallbackPolicy: "never",
    providers: [
      { id: "desktop", kind: "mcp", contributionId: "design", priority: 1, surfaces: ["chat"] },
    ],
  },
]
const options: Parameters<typeof testMcpServer>[1] = {
  credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
}
const answer = (...names: string[]) => ({
  ok: true,
  toolCount: names.length,
  tools: names.map((name) => ({ name })),
  resources: [],
  prompts: [],
  durationMs: 1,
})

const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(async () => {
  await fixture.restore()
  requestResult.mockReset()
  __resetExternalServiceCatalogForTesting()
  registerExternalServices(PLUGIN, services)
  await reconcilePluginExternalServiceConnections(PLUGIN, {
    id: PLUGIN,
    name: "Design",
    version: "1.0.0",
    type: "frontend",
    description: "fixture",
    capabilities: [],
    services,
    mcpServerPresets: [
      {
        id: "design",
        name: "Design",
        transport: "http",
        config: { url: "https://design.example.test/mcp" },
      },
    ],
  })
})

async function managed() {
  const [{ id }] = await listMcpServersByPlugin(PLUGIN)
  await reviewMcpServer(id, true)
  await updateMcpServer(id, { enabled: true })
  return (await getMcpServer(id))!
}
const offered = () => listExternalCapabilities({ pluginId: PLUGIN }).map((c) => c.capabilityId)

describe("testMcpServer", () => {
  it("keeps one discovery for the catalog, the tool rules and paired clients (M08)", async () => {
    const server = await managed()
    requestResult.mockResolvedValue(answer("read_design"))
    await expect(testMcpServer(server, options)).resolves.toMatchObject({ ok: true })
    expect(offered()).toEqual(["read_design"])
    expect(await loadMcpServerToolNames(server.id)).toEqual(["read_design"])
    expect(await getDb().mcpServerSummaries.get(server.id)).toMatchObject({
      toolNames: ["read_design"],
    })
  })

  it("stops offering tools after a failed test and still remembers their names", async () => {
    const server = await managed()
    requestResult.mockResolvedValueOnce(answer("read_design"))
    await testMcpServer(server, options)
    requestResult.mockResolvedValueOnce({ ...answer(), ok: false, error: "refused" })
    await expect(testMcpServer(server, options)).resolves.toMatchObject({ ok: false })
    expect(offered()).toEqual([])
    expect(await loadMcpServerToolNames(server.id)).toEqual(["read_design"])
  })

  it.each([
    ["paused", "paused", () => updateServiceConnectionStatus(connectionId, "suspended")],
    ["its plugin is off", "plugin-off", () => suspendPluginServiceConnections(PLUGIN)],
    [
      "vendor-pending",
      "vendor-pending",
      () => updateServiceConnectionStatus(connectionId, "blocked"),
    ],
  ])("sends nothing while the service is %s (M04)", async (_name, refusal, hold) => {
    const server = await managed()
    await hold()
    await expect(testMcpServer(server, options)).resolves.toMatchObject({ ok: false, refusal })
    expect(requestResult).not.toHaveBeenCalled()
  })

  it.each([
    ["paused", () => updateServiceConnectionStatus(connectionId, "suspended")],
    [
      "paused and resumed",
      async () => {
        await updateServiceConnectionStatus(connectionId, "suspended")
        await updateServiceConnectionStatus(connectionId, "resume")
        // Two writes in one millisecond would share a revision.
        await getDb().serviceConnections.update(connectionId, { updatedAt: "later" })
      },
    ],
  ])("drops the answer of a service that was %s meanwhile", async (_name, interrupt) => {
    const server = await managed()
    requestResult.mockImplementation(async () => {
      await interrupt()
      return answer("read_design")
    })
    await expect(testMcpServer(server, options)).resolves.toMatchObject({
      ok: false,
      refusal: "changed",
    })
    expect(offered()).toEqual([])
    expect(await loadMcpServerToolNames(server.id)).toEqual([])
  })

  it.each([
    ["edited", (id: string) => updateMcpServer(id, { config: { command: "other" } })],
    ["deleted", (id: string) => deleteMcpServer(id)],
  ])("drops the answer of a server that was %s meanwhile", async (_name, interrupt) => {
    const own = await createMcpServer({
      name: "own",
      transport: "stdio",
      config: { command: "fixture" },
      enabled: true,
      trust: { state: "trusted" },
    })
    requestResult.mockImplementation(async () => {
      await interrupt(own.id)
      return answer("old")
    })
    await expect(testMcpServer(own, options)).resolves.toMatchObject({ refusal: "changed" })
    expect(await getDb().mcpCapabilityCache.toArray()).toEqual([])
  })

  it("keeps nothing of a test the caller gave up", async () => {
    const server = await managed()
    const controller = new AbortController()
    requestResult.mockImplementation(async () => {
      controller.abort()
      return answer("read_design")
    })
    await testMcpServer(server, { ...options, signal: controller.signal })
    expect(offered()).toEqual([])
    expect(await loadMcpServerToolNames(server.id)).toEqual([])
  })
})
