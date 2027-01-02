/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  __resetExternalServiceCatalogForTesting,
  registerExternalServices,
  unregisterExternalServicesByPlugin,
} from "@/lib/external-services/catalog"
import {
  inspectOpenApiDocument,
  installReviewedOpenApi,
} from "@/lib/external-services/openapi/importer"
import {
  getOpenApiService,
  setOpenApiServicePaused,
  setOpenApiWorkflowAccess,
} from "@/lib/external-services/openapi/services"
import { usePluginStore } from "@/stores/plugin-runtime"
import { useOpenApiServices } from "./use-openapi-services"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restore()
  __resetExternalServiceCatalogForTesting()
  usePluginStore.setState({ plugins: {} })
})

async function install(owner?: { pluginId: string; serviceId: string; providerId: string }) {
  const document = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Notes", version: "1" },
    servers: [{ url: "https://api.test" }],
    paths: { "/notes": { post: { operationId: "add", responses: {} } } },
  })
  const { connection } = await installReviewedOpenApi({
    inspection: await inspectOpenApiDocument({ document, sourceKind: owner ? "plugin" : "file" }),
    label: "Notes",
    runtimeTargetId: "local",
    approvedOrigins: ["https://api.test"],
    operations: { add: { risk: "write" } },
    ...owner,
  })
  return (await getOpenApiService(connection.id))!
}

it("follows an import, its pause and what workflows may do", async () => {
  const { result } = renderHook(useOpenApiServices)
  expect(result.current).toMatchObject({ apis: [], loading: true })
  const service = await act(() => install())
  await waitFor(() => expect(result.current.apis[0]?.state).toBe("connected"))
  expect(result.current.loading).toBe(false)
  await act(() => setOpenApiWorkflowAccess(service, ["add"]))
  await waitFor(() => expect(result.current.apis[0].workflowAccess).toEqual(["add"]))
  await act(() => setOpenApiServicePaused(service.connection.id, true))
  await waitFor(() => expect(result.current.apis[0].state).toBe("suspended"))
})

it("offers a plugin's API until it is set up, and says when the plugin is off", async () => {
  const owner = { pluginId: "acme", serviceId: "notes", providerId: "rest" }
  const offer = () =>
    registerExternalServices("acme", [
      {
        id: "notes",
        label: "Notes",
        fallbackPolicy: "never",
        providers: [
          { id: "rest", kind: "openapi", contributionId: "api", priority: 1, surfaces: ["chat"] },
        ],
      },
    ])
  const manifest = {
    name: "Acme",
    openApiProviders: [{ id: "api", label: "Notes", source: { type: "bundled", path: "a.json" } }],
  } as unknown as PluginManifest
  usePluginStore.setState({ plugins: { acme: { manifest, path: "/p" } as never } })
  offer()
  const { result } = renderHook(useOpenApiServices)
  expect(result.current.offers).toHaveLength(1)

  await act(() => install(owner))
  await waitFor(() => expect(result.current.apis[0]?.state).toBe("connected"))
  expect(result.current.offers).toEqual([])
  expect(result.current.apis[0].offer?.pluginName).toBe("Acme")

  act(() => void unregisterExternalServicesByPlugin("acme"))
  expect(result.current.apis[0]).toMatchObject({ state: "plugin-off", offer: undefined })
})
