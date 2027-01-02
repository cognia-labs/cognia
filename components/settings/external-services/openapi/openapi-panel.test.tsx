/** @jest-environment jsdom */
import { act, fireEvent, screen } from "@testing-library/react"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  __resetExternalServiceCatalogForTesting,
  registerExternalServices,
} from "@/lib/external-services/catalog"
import { usePluginStore } from "@/stores/plugin-runtime"
import { ImportOpenApiButton, OpenApiPanel } from "./openapi-panel"
import { importTickets, renderPage } from "./test-support"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restore()
  __resetExternalServiceCatalogForTesting()
  usePluginStore.setState({ plugins: {} })
})

const offerFromPlugin = () => {
  const manifest = {
    name: "Acme",
    openApiProviders: [
      {
        id: "api",
        label: "Acme Tickets",
        source: { type: "url", url: "https://acme.test/api.json" },
      },
    ],
  } as unknown as PluginManifest
  usePluginStore.setState({ plugins: { acme: { manifest, path: "/plugins/acme" } as never } })
  registerExternalServices("acme", [
    {
      id: "tickets",
      label: "Tickets",
      fallbackPolicy: "never",
      providers: [
        { id: "rest", kind: "openapi", contributionId: "api", priority: 1, surfaces: ["chat"] },
      ],
    },
  ])
}

it("stays away until there is an API to show", async () => {
  const { container } = renderPage(<OpenApiPanel />)
  expect(container).toBeEmptyDOMElement()
  await act(() => importTickets({ credentials: {} }))
  expect(await screen.findByRole("heading", { name: "Imported APIs" })).toBeInTheDocument()
  expect(screen.getByText("Tickets")).toBeInTheDocument()
})

it("offers a plugin's API for review", () => {
  offerFromPlugin()
  renderPage(<OpenApiPanel />)
  expect(screen.getByText("Acme Tickets")).toBeInTheDocument()
  expect(screen.getByText("Offered by Acme")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Review and connect" }))
  expect(screen.getByRole("dialog")).toHaveTextContent("Connect Acme Tickets")
  expect(screen.getByRole("dialog")).toHaveTextContent("https://acme.test/api.json")
})

it("opens the import from its button", () => {
  renderPage(<ImportOpenApiButton />)
  fireEvent.click(screen.getByRole("button", { name: "Import API" }))
  expect(screen.getByRole("dialog")).toHaveTextContent("Import an API")
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
})
