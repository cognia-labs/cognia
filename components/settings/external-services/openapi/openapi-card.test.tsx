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

import { useOpenApiServices } from "@/hooks/external-services/use-openapi-services"
import { getServiceConnection, listCapabilityGrants } from "@/lib/db/external-services"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { __resetExternalServiceCatalogForTesting } from "@/lib/external-services/catalog"
import { OpenApiCard } from "./openapi-card"
import { importTickets, renderPage } from "./test-support"

jest.setTimeout(30_000)
const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restore()
  mockSecrets.clear()
  mockLocked = false
  __resetExternalServiceCatalogForTesting()
})

/** The card as the panel shows it: it follows the database. */
function LiveCard() {
  const [api] = useOpenApiServices().apis
  return api ? <OpenApiCard api={api} /> : <p>nothing imported</p>
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
const choose = async (name: string) => {
  fireEvent.click(await screen.findByText(name))
}

it("says what the API may do, and pauses and resumes it", async () => {
  const { connection } = await importTickets()
  renderPage(<LiveCard />)
  expect(await screen.findByText("Connected")).toBeInTheDocument()
  expect(screen.getByText("https://api.tickets.test")).toBeInTheDocument()
  expect(screen.getByText("Operations: 1 read, 1 write, 1 destructive.")).toBeInTheDocument()
  press("Pause")
  expect(await screen.findByText("Paused")).toBeInTheDocument()
  expect((await getServiceConnection(connection.id))?.status).toBe("suspended")
  press("Resume")
  expect(await screen.findByText("Connected")).toBeInTheDocument()
})

it("enters, keeps and removes a sign-in", async () => {
  await importTickets({ credentials: {} })
  renderPage(<LiveCard />)
  expect(await screen.findByText("Sign-in needed")).toBeInTheDocument()
  press("Sign-in")
  const token = await screen.findByLabelText("Access token")
  await waitFor(() => expect(token).toBeEnabled())
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  fireEvent.change(token, { target: { value: "s3cret" } })
  press("Save")
  expect(await screen.findByText("Connected")).toBeInTheDocument()
  expect([...mockSecrets.values()].join()).toContain("s3cret")

  press("Sign-in")
  await choose("Remove sign-in")
  expect(await screen.findByText("Sign-in needed")).toBeInTheDocument()
  expect(mockSecrets.size).toBe(0)
})

it("opens chosen changes to workflows and takes them back", async () => {
  const { connection } = await importTickets()
  renderPage(<LiveCard />)
  expect(await screen.findByText("Workflows can only read from it.")).toBeInTheDocument()
  await choose("Workflow access")
  expect(screen.queryByRole("checkbox", { name: /List tickets/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("checkbox", { name: /Open a ticket/ }))
  press("Save")
  expect(await screen.findByText(/^Workflows may also make 1 change/)).toBeInTheDocument()
  expect(await listCapabilityGrants(connection.id)).toMatchObject([
    { operationPatterns: ["createTicket"] },
  ])
  await choose("Workflow access")
  const box = screen.getByRole("checkbox", { name: /Open a ticket/ })
  expect(box).toBeChecked()
  fireEvent.click(box)
  press("Save")
  expect(await screen.findByText("Workflows can only read from it.")).toBeInTheDocument()
})

it("removes the API only when its secret is gone too", async () => {
  await importTickets()
  renderPage(<LiveCard />)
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
  renderPage(<LiveCard />)
  expect(await screen.findByText("Document unreadable")).toBeInTheDocument()
  expect(screen.queryByText("Workflow access")).not.toBeInTheDocument()
  await choose("Update the document")
  expect(await screen.findByRole("dialog")).toHaveTextContent("Update Tickets")
})
