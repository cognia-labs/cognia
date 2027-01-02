import type {
  OpenApiImportRow,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"

import {
  __resetExternalServiceCatalogForTesting,
  listExternalCapabilities,
  listExternalServices,
  registerExternalServices,
} from "../catalog"
import {
  hideOpenApiOperations,
  isOpenApiProviderDeclared,
  openApiOwner,
  projectOpenApiImport,
  USER_OPENAPI_OWNER,
} from "./catalog-projection"
import { compileOpenApiDocument } from "./compiler"

const provider = (...operationIds: string[]) =>
  compileOpenApiDocument({
    openapi: "3.1.0",
    info: { title: "Notes", version: "1" },
    servers: [{ url: "https://api.test" }],
    paths: Object.fromEntries(
      operationIds.map((operationId) => [
        `/${operationId}`,
        { get: { operationId, responses: {} } },
      ])
    ),
  })
const row = (overrides: Partial<OpenApiImportRow> = {}) =>
  ({
    id: "import-1",
    pluginId: USER_OPENAPI_OWNER,
    serviceId: "openapi:1",
    providerId: "openapi",
    label: "Notes",
    sourceKind: "url",
    ...overrides,
  }) as OpenApiImportRow
const connection = { enabledSurfaces: ["chat"] } as ServiceConnection
const shown = () => listExternalCapabilities({}).map(({ capabilityId }) => capabilityId)

beforeEach(() => __resetExternalServiceCatalogForTesting())

it("shows an import as the person's own service, and drops what left its document", () => {
  expect(openApiOwner({})).toBe(USER_OPENAPI_OWNER)
  projectOpenApiImport(row(), connection, provider("list", "find"))
  expect(listExternalServices(USER_OPENAPI_OWNER)[0].definition).toMatchObject({
    label: "Notes",
    fallbackPolicy: "never",
    providers: [{ kind: "openapi", surfaces: ["chat"] }],
  })
  expect(shown()).toEqual(["list", "find"])
  projectOpenApiImport(row(), connection, provider("list"))
  expect(shown()).toEqual(["list"])
  expect(isOpenApiProviderDeclared(row())).toBe(true)
  hideOpenApiOperations(row())
  expect(shown()).toEqual([])
  expect(listExternalServices()).toHaveLength(1)
})

it("shows a plugin's API only inside the service the plugin declares", () => {
  const owned = row({ sourceKind: "plugin", pluginId: "acme", serviceId: "notes" })
  projectOpenApiImport(owned, connection, provider("list"))
  expect(listExternalServices()).toEqual([])
  expect(isOpenApiProviderDeclared(owned)).toBe(false)

  const declare = (kind: "openapi" | "integration") =>
    registerExternalServices("acme", [
      {
        id: "notes",
        label: "Acme",
        fallbackPolicy: "never",
        providers: [
          { id: "openapi", kind, contributionId: "api", priority: 1, surfaces: ["chat"] },
        ],
      },
    ])
  declare("openapi")
  projectOpenApiImport(owned, connection, provider("list"))
  expect(shown()).toEqual(["list"])
  expect(listExternalServices("acme")[0].definition.label).toBe("Acme")
  __resetExternalServiceCatalogForTesting()
  declare("integration")
  expect(isOpenApiProviderDeclared(owned)).toBe(false)
})
