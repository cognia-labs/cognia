/** @jest-environment jsdom */
import { fireEvent, screen, waitFor } from "@testing-library/react"

const mockSecrets = new Map<string, string>()
let mockLocked = false
jest.mock("@/lib/mcp/credentials", () => ({
  ...jest.requireActual<object>("@/lib/mcp/credentials"),
  createMcpCredentialStore: () => ({
    load: async (key: string) => mockSecrets.get(key) ?? null,
    save: async (key: string, value: string) => void mockSecrets.set(key, value),
    delete: async (key: string) => {
      if (mockLocked) throw new Error("keyring is locked")
      mockSecrets.delete(key)
    },
  }),
}))
jest.mock("@/components/ui/dropdown-menu")
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { useServiceEntries } from "@/hooks/external-services/use-service-entries"
import { getServiceConnection, listCapabilityGrants } from "@/lib/db/external-services"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  __resetExternalServiceCatalogForTesting,
  registerExternalServices,
} from "@/lib/external-services/catalog"
import { inspectOpenApiDocument } from "@/lib/external-services/openapi/importer"
import { startOpenApiReview } from "@/lib/external-services/openapi/review"
import { usePluginStore } from "@/stores/plugin-runtime"
import { OpenApiDetail, OpenApiOfferDetail } from "./openapi-detail"
import { importTickets, renderPage, TICKETS_DOCUMENT } from "./test-support"

jest.setTimeout(30_000)
const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restore()
  mockSecrets.clear()
  mockLocked = false
  __resetExternalServiceCatalogForTesting()
  usePluginStore.setState({ plugins: {} })
})

const onConnected = jest.fn()
/** The detail as the page shows it: it follows the database. */
function LiveDetail() {
  const entry = useServiceEntries().entries.find(({ group }) => group === "apis")
  if (entry?.kind === "api") return <OpenApiDetail entry={entry} />
  if (entry?.kind === "offer") return <OpenApiOfferDetail entry={entry} onConnected={onConnected} />
  return <p>nothing imported</p>
}
const toggle = () => screen.getByRole("switch", { name: "Use Tickets" })

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
const choose = async (name: string) => {
  fireEvent.click(await screen.findByText(name))
}

it("says what the API may do, and pauses and resumes it", async () => {
  const { connection } = await importTickets()
  renderPage(<LiveDetail />)
  expect(await screen.findByText("Connected")).toBeInTheDocument()
  expect(screen.getByText("https://api.tickets.test")).toBeInTheDocument()
  expect(screen.getByText("1 read · 1 write · 1 destructive")).toBeInTheDocument()
  expect(screen.getByText("Delete a ticket")).toBeInTheDocument()
  expect(screen.getByText("Tickets, version 2.0")).toBeInTheDocument()
  expect(screen.getByText("A file from this device")).toBeInTheDocument()
  // Both ways of signing in that a callable operation takes, in words.
  expect(screen.getByText(/Access token.*User name and password/)).toBeInTheDocument()
  fireEvent.click(toggle())
  expect(await screen.findByText("Paused")).toBeInTheDocument()
  expect((await getServiceConnection(connection.id))?.status).toBe("suspended")
  expect(screen.queryByRole("button", { name: "Change sign-in" })).not.toBeInTheDocument()
  fireEvent.click(toggle())
  expect(await screen.findByText("Connected")).toBeInTheDocument()
})

it("enters, keeps and removes a sign-in", async () => {
  await importTickets({ credentials: {} })
  renderPage(<LiveDetail />)
  expect(await screen.findByText("Sign-in needed")).toBeInTheDocument()
  press("Sign in")
  const token = await screen.findByLabelText("Access token")
  await waitFor(() => expect(token).toBeEnabled())
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  fireEvent.change(token, { target: { value: "s3cret" } })
  press("Save")
  expect(await screen.findByText("Connected")).toBeInTheDocument()
  expect([...mockSecrets.values()].join()).toContain("s3cret")

  press("Change sign-in")
  await choose("Remove sign-in")
  expect(await screen.findByText("Sign-in needed")).toBeInTheDocument()
  expect(mockSecrets.size).toBe(0)
})

it("opens chosen changes to workflows and takes them back", async () => {
  const { connection } = await importTickets()
  renderPage(<LiveDetail />)
  expect(await screen.findByText("Workflows can only read from it.")).toBeInTheDocument()
  press("Change")
  expect(screen.queryByRole("checkbox", { name: /List tickets/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("checkbox", { name: /Open a ticket/ }))
  press("Save")
  expect(await screen.findByText(/^Workflows may also make 1 change/)).toBeInTheDocument()
  expect(await listCapabilityGrants(connection.id)).toMatchObject([
    { operationPatterns: ["createTicket"] },
  ])
  press("Change")
  const box = screen.getByRole("checkbox", { name: /Open a ticket/ })
  expect(box).toBeChecked()
  fireEvent.click(box)
  press("Save")
  expect(await screen.findByText("Workflows can only read from it.")).toBeInTheDocument()
})

it("removes the API only when its secret is gone too", async () => {
  await importTickets()
  renderPage(<LiveDetail />)
  await choose("Remove")
  mockLocked = true
  const confirm = () => fireEvent.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!)
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Remove Tickets?")
  confirm()
  expect(await screen.findByRole("alert")).toHaveTextContent("keyring is locked")
  expect(await getDb().openApiImports.count()).toBe(1)
  mockLocked = false
  confirm()
  expect(await screen.findByText("nothing imported")).toBeInTheDocument()
  expect(mockSecrets.size).toBe(0)
  expect(await getDb().serviceConnections.count()).toBe(0)
})

it("can still update or remove one whose document no longer reads", async () => {
  const { row } = await importTickets()
  await getDb().openApiImports.update(row.id, { document: "{}", updatedAt: "2099" })
  renderPage(<LiveDetail />)
  expect(await screen.findByText("Document unreadable")).toBeInTheDocument()
  expect(screen.queryByText("Workflow access")).not.toBeInTheDocument()
  await choose("Update the document")
  expect(await screen.findByRole("dialog")).toHaveTextContent("Update Tickets")
})

it("shows the first operations of a long API, and the rest on request", async () => {
  const paths = Object.fromEntries(
    Array.from({ length: 9 }, (_, index) => [
      `/list-${index}`,
      { get: { operationId: `list${index}`, responses: {} } },
    ])
  )
  const document = JSON.stringify({ ...TICKETS_DOCUMENT, security: undefined, paths })
  const inspection = await inspectOpenApiDocument({ document, sourceKind: "file" })
  await importTickets({ inspection, ...startOpenApiReview(inspection.provider), credentials: {} })
  renderPage(<LiveDetail />)
  expect(await screen.findByText("9 read")).toBeInTheDocument()
  expect(screen.getByText("Not needed")).toBeInTheDocument()
  expect(screen.queryByText("list8")).not.toBeInTheDocument()
  press("Show all 9")
  expect(screen.getByText("list8")).toBeInTheDocument()
  press("Show fewer")
  expect(screen.queryByText("list8")).not.toBeInTheDocument()
  // Nothing here changes anything, so there is nothing to open to workflows.
  expect(screen.queryByText("Workflow access")).not.toBeInTheDocument()
})

it("offers a plugin's API for review", async () => {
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
  renderPage(<LiveDetail />)
  expect(await screen.findByText("Acme Tickets")).toBeInTheDocument()
  expect(screen.getByText("Offered by Acme")).toBeInTheDocument()
  press("Review and connect")
  expect(screen.getByRole("dialog")).toHaveTextContent("Connect Acme Tickets")
  expect(screen.getByRole("dialog")).toHaveTextContent("https://acme.test/api.json")
  press("Cancel")
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
})
