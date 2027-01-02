import { runRegisteredAccountTeardownHooks } from "@/lib/accounts/switch-barrier"
import {
  getOpenApiImport,
  getServiceConnection,
  listCapabilityGrants,
  putOpenApiImportConnection,
  suspendPluginServiceConnections,
} from "@/lib/db/external-services"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  __resetExternalServiceCatalogForTesting,
  listExternalCapabilities,
  listExternalServices,
  registerExternalServices,
  unregisterExternalServicesByPlugin,
} from "../catalog"
import type { OpenApiCredentials } from "./credentials"
import {
  inspectOpenApiDocument,
  installReviewedOpenApi,
  type InstallReviewedOpenApiInput,
} from "./importer"
import {
  changeOpenApiCredentials,
  getOpenApiService,
  getOpenApiWorkflowAccess,
  isOpenApiServiceActive,
  listOpenApiRisks,
  listOpenApiServices,
  listOpenApiSignIns,
  projectOpenApiServices,
  removeOpenApiService,
  setOpenApiServicePaused,
  setOpenApiWorkflowAccess,
} from "./services"

jest.setTimeout(30_000)

const DOCUMENT = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1" },
  servers: [{ url: "https://api.example.test" }],
  security: [{ token: [] }],
  components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
  paths: {
    "/tickets": {
      get: { operationId: "listTickets", responses: {} },
      post: { operationId: "createTicket", responses: {} },
      delete: { operationId: "clear*", responses: {} },
    },
  },
})
const operations = {
  listTickets: { risk: "read" as const },
  createTicket: { risk: "write" as const },
  "clear*": { risk: "destructive" as const },
}

const restoreDb = setupDbTestFixture({ seeded: false })
const secrets = new Map<string, OpenApiCredentials>()
const store = {
  load: async (id: string) => secrets.get(id) ?? {},
  save: async (id: string, value: OpenApiCredentials) => void secrets.set(id, value),
  delete: async (id: string) => void secrets.delete(id),
}

async function install(overrides: Partial<InstallReviewedOpenApiInput> = {}, id = "one") {
  const inspection =
    overrides.inspection ??
    (await inspectOpenApiDocument({
      document: DOCUMENT,
      sourceKind: overrides.pluginId ? "plugin" : "file",
    }))
  return installReviewedOpenApi(
    {
      inspection,
      label: "Tickets",
      runtimeTargetId: "local",
      approvedOrigins: ["https://api.example.test"],
      operations,
      credentials: { token: { secret: "tok" } },
      ...overrides,
    },
    {
      fetch: jest.fn(),
      hash: async (value) => `h${value.length}-${value.includes('"risk":"read"],')}`,
      persist: putOpenApiImportConnection,
      credentials: store,
      randomUUID: () => id,
    }
  )
}

const offered = () =>
  listExternalCapabilities({ surface: "chat" }).map((entry) => entry.capabilityId)

describe("imported API services", () => {
  beforeEach(async () => {
    await restoreDb()
    secrets.clear()
    __resetExternalServiceCatalogForTesting()
  })

  it("is there and usable after a restart", async () => {
    const { row, connection } = await install()
    // What a new process starts from: the database and the secret store.
    await runRegisteredAccountTeardownHooks()
    expect(listExternalServices()).toEqual([])

    expect(await projectOpenApiServices()).toBe(1)
    expect(offered()).toEqual(["listTickets", "createTicket", "clear*"])
    const service = await getOpenApiService(connection.id)
    expect(service?.row).toEqual(row)
    expect(service?.provider.operations.map(({ risk }) => risk)).toEqual([
      "read",
      "write",
      "destructive",
    ])
    expect(isOpenApiServiceActive(service!, "chat")).toBe(true)
    expect(isOpenApiServiceActive(service!, "workflow")).toBe(true)
  })

  it("offers nothing while paused and everything once resumed", async () => {
    const { connection } = await install()
    expect(await listOpenApiRisks("chat")).toEqual(new Set(["read", "write", "destructive"]))
    await setOpenApiServicePaused(connection.id, true)
    expect(await listOpenApiRisks("chat")).toEqual(new Set())
    await setOpenApiServicePaused(connection.id, false)
    expect((await listOpenApiRisks("chat")).size).toBe(3)
  })

  it("follows the sign-in, also while paused", async () => {
    const { connection } = await install({ credentials: {} })
    expect(connection.status).toBe("needs-auth")
    const service = (await getOpenApiService(connection.id))!
    expect(await listOpenApiSignIns(service.row.id, store)).toEqual({})
    await expect(
      changeOpenApiCredentials(service, { token: { secret: " new " } }, store)
    ).resolves.toMatchObject({ status: "connected" })
    expect(secrets.get(service.row.id)).toEqual({ token: { secret: "new" } })
    // A field that was left alone keeps what is stored, and nothing hands it back.
    await changeOpenApiCredentials(service, { token: { secret: "" } }, store)
    expect(secrets.get(service.row.id)).toEqual({ token: { secret: "new" } })
    expect(await listOpenApiSignIns(service.row.id, store)).toEqual({ token: {} })

    await setOpenApiServicePaused(connection.id, true)
    await expect(changeOpenApiCredentials(service, { token: null }, store)).resolves.toMatchObject({
      status: "suspended",
    })
    await expect(setOpenApiServicePaused(connection.id, false)).resolves.toMatchObject({
      status: "needs-auth",
    })
  })

  it("grants workflows exactly the changes that were chosen", async () => {
    const { connection } = await install()
    const service = (await getOpenApiService(connection.id))!
    await setOpenApiWorkflowAccess(service, ["listTickets", "createTicket", "clear*", "nope"])
    // A read needs no grant, and a pattern would cover operations nobody chose.
    expect(await getOpenApiWorkflowAccess(connection.id)).toEqual(["createTicket"])
    expect(await listCapabilityGrants(connection.id)).toEqual([
      expect.not.objectContaining({ allowDestructive: true }),
    ])
    await setOpenApiWorkflowAccess(service, [])
    expect(await listCapabilityGrants(connection.id)).toEqual([])
  })

  it("takes the grants back when what was reviewed changes", async () => {
    const first = await install()
    await setOpenApiWorkflowAccess((await getOpenApiService(first.connection.id))!, [
      "createTicket",
    ])
    await install({ replaces: first, credentials: undefined, label: "Tickets 2" })
    expect(await getOpenApiWorkflowAccess(first.connection.id)).toEqual(["createTicket"])
    await install({
      replaces: first,
      credentials: undefined,
      operations: { ...operations, createTicket: { risk: "destructive" } },
    })
    expect(await getOpenApiWorkflowAccess(first.connection.id)).toEqual([])
    expect(await listOpenApiServices()).toHaveLength(1)
  })

  it("stays paused when a new version of the document is imported", async () => {
    const first = await install()
    await setOpenApiServicePaused(first.connection.id, true)
    const second = await install({ replaces: first })
    expect(second.connection).toMatchObject({ status: "suspended", suspendedBy: "user" })
  })

  it("removes every trace", async () => {
    const { row, connection } = await install()
    const kept = await install({ label: "Other" }, "two")
    await setOpenApiWorkflowAccess((await getOpenApiService(connection.id))!, ["createTicket"])

    await removeOpenApiService(row.id, store)
    expect(await getOpenApiImport(row.id)).toBeUndefined()
    expect(await getServiceConnection(connection.id)).toBeUndefined()
    expect(await listCapabilityGrants(connection.id)).toEqual([])
    expect([...secrets.keys()]).toEqual([kept.row.id])
    expect(listExternalServices().map(({ definition }) => definition.label)).toEqual(["Other"])
  })

  it("keeps the service when its secret cannot be deleted", async () => {
    const { row } = await install()
    await expect(
      removeOpenApiService(row.id, {
        ...store,
        delete: async () => Promise.reject(new Error("locked")),
      })
    ).rejects.toThrow("locked")
    expect(await listOpenApiServices()).toHaveLength(1)
  })

  it("shows an import whose document no longer compiles instead of failing the list", async () => {
    const { row, connection } = await install()
    await putOpenApiImportConnection({ ...row, document: "{}", updatedAt: "2099" }, connection)
    const [service] = await listOpenApiServices()
    expect(service.provider).toBeNull()
    expect(await projectOpenApiServices()).toBe(0)
  })

  describe("declared by a plugin", () => {
    const declare = () =>
      registerExternalServices("acme", [
        {
          id: "tickets",
          label: "Acme",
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
      ])
    const fromPlugin = { pluginId: "acme", serviceId: "tickets", providerId: "rest" }

    it("is usable only while its plugin runs and offers it", async () => {
      declare()
      const { connection } = await install(fromPlugin)
      expect(offered()).toHaveLength(3)
      unregisterExternalServicesByPlugin("acme")
      const service = (await getOpenApiService(connection.id))!
      expect(isOpenApiServiceActive(service, "chat")).toBe(false)
      expect(await projectOpenApiServices("acme")).toBe(1)
      expect(listExternalServices()).toEqual([])

      declare()
      await projectOpenApiServices("acme")
      expect(offered()).toHaveLength(3)
      expect(isOpenApiServiceActive(service, "chat")).toBe(true)
      await suspendPluginServiceConnections("acme")
      expect(await listOpenApiRisks("chat")).toEqual(new Set())
    })

    it("leaves the plugin's service in place when its import is removed", async () => {
      declare()
      const { row } = await install(fromPlugin)
      await removeOpenApiService(row.id, store)
      expect(offered()).toEqual([])
      expect(listExternalServices("acme")).toHaveLength(1)
    })
  })
})
