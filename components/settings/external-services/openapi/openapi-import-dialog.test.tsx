/** @jest-environment jsdom */
import { fireEvent, screen, waitFor, within } from "@testing-library/react"

const mockSecrets = new Map<string, string>()
jest.mock("@/lib/mcp/credentials", () => ({
  ...jest.requireActual<object>("@/lib/mcp/credentials"),
  createMcpCredentialStore: () => ({
    load: async (key: string) => mockSecrets.get(key) ?? null,
    save: async (key: string, value: string) => void mockSecrets.set(key, value),
    delete: async (key: string) => void mockSecrets.delete(key),
  }),
}))
const mockFetch = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual<object>("@/lib/network/proxy-fetch"),
  proxyFetch: (...args: unknown[]) => mockFetch(...args),
}))
const mockReadFile = jest.fn()
jest.mock("@/lib/plugin/bridge/plugin-file-path", () => ({
  ...jest.requireActual<object>("@/lib/plugin/bridge/plugin-file-path"),
  readContainedPluginFile: (...args: unknown[]) => mockReadFile(...args),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { __resetExternalServiceCatalogForTesting } from "@/lib/external-services/catalog"
import type { OfferedOpenApi } from "@/lib/external-services/openapi/plugin-source"
import { selectOption } from "@/lib/testing/select-option"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { OpenApiImportDialog } from "./openapi-import-dialog"
import { importTickets, renderPage, TICKETS_DOCUMENT } from "./test-support"

jest.setTimeout(30_000)
mountWindowedRows()

const restore = setupDbTestFixture({ seeded: false })
const onClose = jest.fn()

beforeEach(async () => {
  await restore()
  jest.clearAllMocks()
  mockFetch.mockReset()
  mockSecrets.clear()
  __resetExternalServiceCatalogForTesting()
})

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const chooseFile = (document: object | string) => {
  const text = typeof document === "string" ? document : JSON.stringify(document)
  const file = new File([text], "openapi.json", { type: "application/json" })
  // jsdom files have no `text`.
  Object.defineProperty(file, "text", { value: async () => text })
  fireEvent.change(fileInput(), { target: { files: [file] } })
}
const fileInput = () => document.querySelector<HTMLInputElement>('input[type="file"]')!
const reviewing = () => screen.findByLabelText("Name")

describe("importing an API", () => {
  it("goes from an address through every review to a connected API", async () => {
    const referring = {
      ...TICKETS_DOCUMENT,
      paths: {
        ...TICKETS_DOCUMENT.paths,
        "/tickets": { $ref: "https://specs.test/tickets.json#/tickets" },
      },
    }
    mockFetch.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.startsWith("https://specs.test")
              ? { tickets: TICKETS_DOCUMENT.paths["/tickets"] }
              : referring
          )
        )
    )
    renderPage(<OpenApiImportDialog onClose={onClose} />)
    expect(screen.getByRole("button", { name: "Read document" })).toBeDisabled()
    type("Document address", " https://tickets.test/openapi.json ")
    press("Read document")

    // Nothing was asked of the other address before the person allows it.
    expect(await screen.findByText("https://specs.test")).toBeInTheDocument()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    press("Allow and continue")

    expect(await reviewing()).toHaveValue("Tickets")
    expect(screen.getByLabelText("https://api.tickets.test")).toBeChecked()
    expect(screen.getByText(/old.tickets.test.* not HTTPS/)).toBeInTheDocument()
    expect(
      screen.getByText("Needs a sign-in that Cognia does not support: sso (oauth2)")
    ).toBeInTheDocument()
    expect(screen.getByText("3 of 4 operations can be called.")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("checkbox", { name: /Delete a ticket/ }))
    expect(screen.getByText("2 of 4 operations can be called.")).toBeInTheDocument()
    await selectOption(screen.getByLabelText("Risk of List tickets"), "write")
    type("Name", "Support tickets")
    press("Continue to sign-in")

    // Only what the operations left in can use is asked for.
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Connect without signing in" })).toBeEnabled()
    type("Access token", "s3cret")
    press("Connect")
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith("Support tickets is connected.")

    const [row] = await getDb().openApiImports.toArray()
    expect(row).toMatchObject({
      label: "Support tickets",
      sourceUrl: "https://tickets.test/openapi.json",
      approvedOrigins: ["https://api.tickets.test"],
      approvedExternalRefOrigins: ["https://specs.test"],
      operations: {
        listTickets: { risk: "write" },
        createTicket: { risk: "write" },
        deleteTicket: { risk: "destructive", disabled: true },
      },
    })
    const [connection] = await getDb().serviceConnections.toArray()
    expect(connection.status).toBe("connected")
    expect([...mockSecrets.values()].join()).toContain("s3cret")
    expect(JSON.stringify([row, connection])).not.toContain("s3cret")
  })

  it("reads a file and can leave the sign-in for later", async () => {
    const onConnected = jest.fn()
    renderPage(<OpenApiImportDialog onClose={onClose} onConnected={onConnected} />)
    chooseFile(TICKETS_DOCUMENT)
    await reviewing()
    expect(mockFetch).not.toHaveBeenCalled()
    press("Continue to sign-in")
    press("Connect without signing in")
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith("Tickets was added. Enter its sign-in to use it.")
    const [connection] = await getDb().serviceConnections.toArray()
    expect(connection.status).toBe("needs-auth")
    expect(onConnected).toHaveBeenCalledWith(connection.id)
  })

  it("says what is wrong with a document and lets the person choose another", async () => {
    renderPage(<OpenApiImportDialog onClose={onClose} />)
    chooseFile({ swagger: "2.0", paths: {} })
    expect(await screen.findByRole("alert")).toHaveTextContent("Swagger 2.0")
    type("Document address", "http://tickets.test/openapi.json")
    press("Read document")
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("https://"))
    expect(mockFetch).not.toHaveBeenCalled()

    const large = new File([""], "large.json")
    Object.defineProperty(large, "size", { value: 3 * 1024 * 1024 })
    fireEvent.change(fileInput(), { target: { files: [large] } })
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("larger than 2 MB"))
  })

  it("asks for the base address of a document without one", async () => {
    renderPage(<OpenApiImportDialog onClose={onClose} />)
    chooseFile({
      ...TICKETS_DOCUMENT,
      servers: [{ url: "/v1" }],
      security: [],
    })
    await reviewing()
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled()
    const base = screen.getByLabelText("Base address")
    fireEvent.change(base, { target: { value: "https://own.test" } })
    fireEvent.blur(base)
    expect(await screen.findByLabelText("https://own.test")).toBeChecked()
    fireEvent.change(base, { target: { value: "https://me:pw@own.test" } })
    fireEvent.blur(base)
    expect(screen.getByRole("alert")).toHaveTextContent("user name or password")
  })

  it("keeps the dialog and the answers when the connection cannot be stored", async () => {
    renderPage(<OpenApiImportDialog onClose={onClose} />)
    chooseFile(TICKETS_DOCUMENT)
    await reviewing()
    press("Continue to sign-in")
    type("Access token", "s3cret")
    const put = jest
      .spyOn(getDb().openApiImports, "put")
      .mockRejectedValueOnce(new Error("disk full"))
    press("Connect")
    expect(await screen.findByRole("alert")).toHaveTextContent("disk full")
    put.mockRestore()
    expect(onClose).not.toHaveBeenCalled()
    // A secret without its rows would never be found again.
    expect(mockSecrets.size).toBe(0)
    expect(screen.getByLabelText("Access token")).toHaveValue("s3cret")
  })

  it("updates an imported API in place, and points at what is new", async () => {
    const service = await importTickets()
    const { paths } = TICKETS_DOCUMENT
    renderPage(<OpenApiImportDialog replaces={service} onClose={onClose} />)
    chooseFile({
      ...TICKETS_DOCUMENT,
      paths: {
        ...paths,
        "/tickets": { ...paths["/tickets"], put: { operationId: "replaceAll", responses: {} } },
      },
    })
    expect(await reviewing()).toHaveValue("Tickets")
    const rows = within(screen.getByTestId("openapi-operations")).getAllByRole("listitem")
    expect(rows[0]).toHaveTextContent("replaceAll")
    expect(rows[0]).toHaveTextContent("New")
    expect(screen.getAllByText("New")).toHaveLength(1)
    press("Continue to sign-in")
    expect(screen.getByLabelText("Access token")).toHaveAttribute(
      "placeholder",
      "Saved. Type to replace it"
    )
    press("Update")
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    const [row, ...others] = await getDb().openApiImports.toArray()
    expect(others).toEqual([])
    expect(row.id).toBe(service.row.id)
    expect(Object.keys(row.operations)).toContain("replaceAll")
    expect([...mockSecrets.values()].join()).toContain("s3cret")
  })

  it("reads the document a plugin brings", async () => {
    mockReadFile.mockResolvedValue(JSON.stringify(TICKETS_DOCUMENT))
    const offer: OfferedOpenApi = {
      pluginId: "acme",
      pluginName: "Acme",
      pluginPath: "/plugins/acme",
      serviceId: "tickets",
      providerId: "rest",
      definition: {
        id: "tickets-api",
        label: "Acme Tickets",
        source: { type: "bundled", path: "api.json" },
      },
    }
    renderPage(<OpenApiImportDialog offer={offer} onClose={onClose} />)
    expect(screen.getByText("Acme brings the document with it.")).toBeInTheDocument()
    press("Read document")
    expect(await reviewing()).toHaveValue("Acme Tickets")
    press("Continue to sign-in")
    press("Connect without signing in")
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect((await getDb().openApiImports.toArray())[0]).toMatchObject({
      pluginId: "acme",
      serviceId: "tickets",
      providerId: "rest",
      sourceKind: "plugin",
    })
  })
})
