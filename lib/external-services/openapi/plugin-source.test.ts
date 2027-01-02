import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getOpenApiImport, listServiceConnections } from "@/lib/db/external-services"
import {
  registerExternalServicesForPlugin,
  unregisterExternalServicesForPlugin,
} from "@/lib/plugin/bridge/external-services-bridge"
import {
  __resetExternalServiceCatalogForTesting,
  listExternalCapabilities,
  listExternalServices,
} from "../catalog"
import { purgePluginExternalServices } from "../lifecycle"
import { installReviewedOpenApi } from "./importer"
import { isImportOf, listOfferedOpenApis, loadOfferedOpenApi } from "./plugin-source"
import { createOpenApiCredentialStore } from "./credentials"
import { getOpenApiService, isOpenApiServiceActive } from "./services"

const mockSecrets = new Map<string, string>()
jest.mock("@/lib/mcp/credentials", () => ({
  ...jest.requireActual<object>("@/lib/mcp/credentials"),
  createMcpCredentialStore: () => ({
    load: async (key: string) => mockSecrets.get(key) ?? null,
    save: async (key: string, value: string) => void mockSecrets.set(key, value),
    delete: async (key: string) => void mockSecrets.delete(key),
  }),
}))

jest.setTimeout(30_000)

const DOCUMENT = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1" },
  servers: [{ url: "https://api.acme.test" }, { url: "https://elsewhere.test" }],
  security: [{ token: [] }],
  components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
  paths: {
    "/search": { post: { operationId: "search", responses: {} } },
    "/tickets": { post: { operationId: "createTicket", responses: {} } },
  },
})

function manifest(source: NonNullable<PluginManifest["openApiProviders"]>[number]["source"]) {
  return {
    id: "acme",
    name: "Acme",
    version: "1.0.0",
    description: "",
    type: "frontend",
    capabilities: [],
    openApiProviders: [
      {
        id: "tickets-api",
        label: "Acme Tickets",
        source,
        allowedOrigins: ["https://api.acme.test/"],
        riskOverrides: [{ operationId: "search", risk: "read" }],
      },
    ],
    services: [
      {
        id: "tickets",
        label: "Tickets",
        fallbackPolicy: "never",
        providers: [
          {
            id: "rest",
            kind: "openapi",
            contributionId: "tickets-api",
            priority: 1,
            surfaces: ["chat", "workflow"],
          },
        ],
      },
    ],
  } as unknown as PluginManifest
}

const bundled = manifest({ type: "bundled", path: "api/tickets.json" })
const plugins = (value: PluginManifest) => ({ acme: { manifest: value, path: "/plugins/acme" } })
const offer = (value = bundled) => listOfferedOpenApis(listExternalServices(), plugins(value))[0]
const operationsShown = () => listExternalCapabilities({ pluginId: "acme" }).length

const restoreDb = setupDbTestFixture({ seeded: false })

describe("an API a plugin declares", () => {
  const readFile = jest.fn(async () => DOCUMENT)

  beforeEach(async () => {
    await restoreDb()
    mockSecrets.clear()
    readFile.mockClear()
    __resetExternalServiceCatalogForTesting()
    registerExternalServicesForPlugin("acme", bundled)
  })

  it("is offered only while its plugin runs", () => {
    expect(offer()).toMatchObject({
      pluginName: "Acme",
      serviceId: "tickets",
      providerId: "rest",
      definition: { label: "Acme Tickets" },
    })
    expect(listOfferedOpenApis(listExternalServices(), {})).toEqual([])
    unregisterExternalServicesForPlugin("acme")
    expect(offer()).toBeUndefined()
  })

  it("reads the shipped document with the plugin's risks, inside its origins", async () => {
    const { provider, sourceKind } = await loadOfferedOpenApi(offer(), {}, undefined, readFile)
    expect(readFile).toHaveBeenCalledWith("acme", "/plugins/acme", "api/tickets.json")
    expect(sourceKind).toBe("plugin")
    expect(provider.allowedOrigins).toEqual(["https://api.acme.test"])
    expect(provider.unusableServers).toEqual([
      { url: "https://elsewhere.test", reason: "not-allowed" },
    ])
    expect(provider.operations.map(({ risk }) => risk)).toEqual(["read", "write"])
  })

  it("fetches a document the plugin only names", async () => {
    const remote = manifest({ type: "url", url: "https://acme.test/openapi.json" })
    const fetch = jest.fn(async () => new Response(DOCUMENT))
    const inspection = await loadOfferedOpenApi(
      offer(remote),
      {},
      {
        fetch,
        hash: async () => "h",
        persist: jest.fn(),
        credentials: createOpenApiCredentialStore(),
        randomUUID: () => "one",
      }
    )
    expect(fetch).toHaveBeenCalledWith("https://acme.test/openapi.json", expect.anything())
    expect(inspection).toMatchObject({
      sourceKind: "plugin",
      sourceUrl: "https://acme.test/openapi.json",
    })
  })

  it("takes the person's review, follows the plugin, and goes with it", async () => {
    const offered = offer()
    const { row, connection } = await installReviewedOpenApi({
      inspection: await loadOfferedOpenApi(offered, {}, undefined, readFile),
      label: offered.definition.label,
      runtimeTargetId: "local",
      pluginId: offered.pluginId,
      serviceId: offered.serviceId,
      providerId: offered.providerId,
      approvedOrigins: ["https://api.acme.test"],
      operations: { search: { risk: "read" }, createTicket: { risk: "write" } },
      credentials: { token: { secret: "tok" } },
    })
    expect(isImportOf(offered, row)).toBe(true)
    expect(isImportOf(offered, { ...row, sourceKind: "url" })).toBe(false)
    expect(operationsShown()).toBe(2)

    unregisterExternalServicesForPlugin("acme")
    const service = (await getOpenApiService(connection.id))!
    expect(isOpenApiServiceActive(service, "chat")).toBe(false)

    // Enabling the plugin again registers its service and lists what was reviewed.
    registerExternalServicesForPlugin("acme", bundled)
    for (let turn = 0; turn < 50 && operationsShown() === 0; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(operationsShown()).toBe(2)
    expect(isOpenApiServiceActive(service, "chat")).toBe(true)

    expect(mockSecrets.size).toBe(1)
    await purgePluginExternalServices("acme")
    expect(mockSecrets.size).toBe(0)
    expect(await getOpenApiImport(row.id)).toBeUndefined()
    expect(await listServiceConnections()).toEqual([])
  })
})
