/** @jest-environment jsdom */

jest.mock("@/lib/plugin/api/use-plugin-translations", () => ({
  usePluginTranslations: () => (key: string) => key,
}))
let mockQuery = ""
jest.mock("next/navigation", () => ({
  ...jest.requireActual<object>("next/navigation"),
  useSearchParams: () => new URLSearchParams(mockQuery),
}))
let mockWidth = 0
jest.mock("@/hooks/use-element-width", () => ({ useElementWidth: () => mockWidth }))
jest.mock("@/hooks/external-services/use-auth-connections", () => ({
  useAuthConnections: () => mockAccounts,
}))
const mockRetry = jest.fn()
const mockAccounts = {
  rows: [] as unknown[],
  providers: [] as unknown[],
  failed: [] as string[],
  loading: false,
  retry: mockRetry,
}
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
const mockDiscover = jest.fn()
const mockReach = { available: true }
const mockGateway = { local: "tauri", gateway: "tauri" }
jest.mock("@/hooks/platform/use-surface-reach", () => ({ useSurfaceReach: () => mockReach }))
jest.mock("@/hooks/plugins/use-external-service-runtime-profile", () => ({
  useExternalServiceRuntimeProfile: () => mockGateway,
}))
jest.mock("@/lib/ai/agent/execution/sidecar-feature-client", () => ({
  defaultClient: { requestResult: (...args: unknown[]) => mockDiscover(...args) },
}))
const mockSecrets = new Map<string, string>()
jest.mock("@/lib/mcp/credentials", () => ({
  resolveMcpSecrets: async (value: unknown) => value,
  createMcpCredentialStore: () => ({
    load: async (key: string) => mockSecrets.get(key) ?? null,
    save: async (key: string, value: string) => void mockSecrets.set(key, value),
    delete: async (key: string) => void mockSecrets.delete(key),
  }),
}))
jest.mock("@/lib/db/mcp-audit-log", () => ({ appendMcpAuditLog: async () => undefined }))
const mockServer: McpServer = {
  pluginId: "figma",
  id: "server-1",
  name: "desktop",
  transport: "http",
  config: { url: "http://127.0.0.1:3845/mcp" },
  enabled: true,
  trust: { state: "trusted" },
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  disallowedTools: ["blocked"],
  managedBy: {
    pluginId: "figma",
    serviceId: "figma",
    providerId: "desktop",
    contributionId: "figma-desktop",
    sourceVersion: "1",
    specFingerprint: "fp",
  },
}
const connection: ServiceConnection = {
  id: "plugin:figma:figma:desktop:account",
  pluginId: "figma",
  serviceId: "figma",
  providerId: "desktop",
  runtimeTargetId: "local",
  accountLabel: "Figma Desktop",
  status: "connected",
  providerFingerprint: "fp",
  providerRef: { kind: "mcp", serverId: mockServer.id },
  enabledSurfaces: ["chat", "workflow"],
  createdAt: "2026-08-23T00:00:00.000Z",
  updatedAt: "2026-08-23T00:00:00.000Z",
}
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import type { McpServer } from "@cognia/agent-config-types"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import en from "@/i18n/messages/en/settings/externalServices.json"
import zh from "@/i18n/messages/zh-CN/settings/externalServices.json"
import { createBrowserSite } from "@/lib/db/browser-sites"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  __resetExternalServiceCatalogForTesting,
  registerExternalServices,
  listExternalCapabilities,
} from "@/lib/external-services/catalog"
import { __resetManagedMcpChatSurfacesForTesting } from "@/lib/external-services/providers/mcp-chat"
import { getDocsProvider } from "@/lib/docs-providers"
import { listSlashCommands } from "@/lib/slash-commands/registry"
import { ExternalServicesSection } from "./external-services-section"
import { importTickets, renderPage } from "./openapi/test-support"

const VERIFIED = (count: number) => en.services.check.verified.replace("{count}", String(count))
const capabilities = (...tools: string[]) => ({
  ok: true,
  tools: tools.map((name) => ({ name })),
  prompts: [],
  resources: [],
  durationMs: 1,
})

describe("ExternalServicesSection", () => {
  const restore = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restore()
    mockDiscover.mockReset()
    mockQuery = ""
    mockWidth = 0
    Object.assign(mockAccounts, { rows: [], providers: [], failed: [], loading: false })
    __resetExternalServiceCatalogForTesting()
    __resetManagedMcpChatSurfacesForTesting()
  })
  /** The managed server behind a service, with or without the plugin that offers it. */
  const connect = async (overrides: Partial<ServiceConnection> = {}) => {
    await getDb().mcpServers.put(mockServer)
    await getDb().serviceConnections.put({ ...connection, ...overrides } as ServiceConnection)
  }
  const install = (id = "figma", label = "Figma") =>
    registerExternalServices(id, [
      {
        id,
        label,
        fallbackPolicy: "never",
        providers: [
          {
            id: "desktop",
            kind: "mcp",
            contributionId: "figma-desktop",
            priority: 1,
            surfaces: ["chat"],
          },
        ],
      },
    ])
  const entry = (name: string | RegExp) =>
    within(screen.getByRole("navigation", { name: "Services" })).findByRole("button", { name })
  const findEntry = async (name: string | RegExp) => {
    await screen.findByRole("navigation", { name: "Services" })
    return entry(name)
  }
  const toggle = (name = "Use Figma Desktop") => screen.findByRole("switch", { name })
  const test = async () =>
    fireEvent.click(await screen.findByRole("button", { name: "Test connection" }))

  it("shows what can be connected until there is something, and then opens it", async () => {
    renderPage(<ExternalServicesSection />)
    expect(await screen.findByText("Nothing is connected yet")).toBeInTheDocument()
    expect(screen.queryByRole("navigation", { name: "Services" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Connect a website/ }))
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Shop" } })
    fireEvent.change(screen.getByLabelText("Allowed domains"), { target: { value: "shop.test" } })
    fireEvent.change(screen.getByLabelText("Sign-in address"), {
      target: { value: "https://shop.test/login" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Create connection" }))
    expect(await screen.findByRole("heading", { name: "Shop" })).toBeInTheDocument()
    expect(await findEntry(/Shop/)).toHaveAttribute("aria-current", "true")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("offers every way to connect from its one button", async () => {
    await connect()
    renderPage(<ExternalServicesSection />)
    const open = async (name: RegExp) => {
      fireEvent.click(await screen.findByTestId("external-services-connect"))
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name }))
    }
    await open(/Import an API/)
    expect(screen.getByRole("dialog")).toHaveTextContent("Document address")
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await open(/Connect a website/)
    expect(screen.getByRole("dialog")).toHaveTextContent("Allowed domains")
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("keeps websites, imported APIs and leftovers apart", async () => {
    await connect()
    await connect({
      id: "api-1",
      accountLabel: "Leftover API",
      providerRef: { kind: "openapi", accountId: "a", importId: "import-1" },
    } as Partial<ServiceConnection>)
    await createBrowserSite({
      name: "Shop",
      domains: ["shop.test"],
      runtimeTargetId: "local",
      allowUploads: false,
    })
    await importTickets()
    renderPage(<ExternalServicesSection />)
    await findEntry(/Tickets/)
    const names = (group: RegExp) =>
      within(screen.getByRole("region", { name: group }))
        .getAllByRole("button")
        .map((row) => row.textContent)
    expect(names(/^APIs/)).toEqual([expect.stringContaining("Tickets")])
    expect(names(/^Websites/)).toEqual([expect.stringContaining("Shop")])
    // The plugin behind this one is gone.
    expect(names(/^Other connections/)).toEqual([expect.stringContaining("Figma Desktop")])
    expect(screen.queryByText("Leftover API")).not.toBeInTheDocument()
    expect(screen.queryByRole("region", { name: /^Plugin services/ })).not.toBeInTheDocument()
  })

  it("opens the service a link names, until another one is chosen", async () => {
    await connect()
    install()
    install("linear", "Linear")
    mockQuery = "section=services&service=linear"
    renderPage(<ExternalServicesSection />)
    expect(await screen.findByRole("heading", { name: "Linear" })).toBeInTheDocument()
    fireEvent.click(await findEntry(/Figma/))
    expect(screen.getByRole("heading", { name: "Figma" })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Linear" })).not.toBeInTheDocument()
  })

  it("keeps the open entry while the list is searched", async () => {
    await connect()
    install()
    install("linear", "Linear")
    renderPage(<ExternalServicesSection />)
    await findEntry(/Figma/)
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "lin" } })
    expect(screen.queryByTestId("service-entry-service:figma:figma")).not.toBeInTheDocument()
    expect(await entry(/Linear/)).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Figma" })).toBeInTheDocument()
  })

  it("takes turns between the list and one entry where only one column fits", async () => {
    mockWidth = 380
    await connect()
    install()
    renderPage(<ExternalServicesSection />)
    const figma = await findEntry(/Figma/)
    expect(screen.queryByRole("heading", { name: "Figma" })).not.toBeInTheDocument()
    fireEvent.click(figma)
    expect(screen.getByRole("heading", { name: "Figma" })).toBeInTheDocument()
    expect(screen.queryByRole("navigation", { name: "Services" })).not.toBeInTheDocument()
    const back = screen.getByRole("button", { name: "All services" })
    expect(back).toHaveFocus()
    fireEvent.click(back)
    // The focus goes back to the row it came from.
    await waitFor(() =>
      expect(screen.getByTestId("service-entry-service:figma:figma")).toHaveFocus()
    )
  })

  it("counts what is connected, and nothing else", async () => {
    await importTickets()
    await connect()
    install()
    renderPage(<ExternalServicesSection />)
    await findEntry(/Tickets/)
    expect(screen.getByText("1 connected")).toBeInTheDocument()
  })

  it("names the accounts it could not read and tries again", async () => {
    mockAccounts.failed = ["google", "access"]
    await connect()
    renderPage(<ExternalServicesSection />)
    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent(en.connections.unread.google)
    expect(alert).toHaveTextContent(en.connections.unread.access)
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }))
    expect(mockRetry).toHaveBeenCalledTimes(1)
    await findEntry(/Figma Desktop/)
  })

  it("does not say that nothing is connected while it is still reading", async () => {
    mockAccounts.loading = true
    renderPage(<ExternalServicesSection />)
    await act(async () => {})
    expect(screen.queryByText("Nothing is connected yet")).not.toBeInTheDocument()
  })

  it("calls audited discovery only on request, recovering from a failure without counting denied tools", async () => {
    await connect()
    install()
    mockDiscover
      .mockRejectedValueOnce(new Error("test fixture offline"))
      .mockResolvedValueOnce(capabilities("blocked"))
      .mockResolvedValueOnce(capabilities("get_context", "blocked"))
    const first = renderPage(<ExternalServicesSection />)
    await findEntry(/Figma.*Not tested/)
    expect(mockDiscover).not.toHaveBeenCalled()
    await test()
    expect(await screen.findByText(en.services.check.failed)).toBeVisible()
    expect(mockDiscover).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "mcp-discover" }),
      expect.any(AbortSignal)
    )
    await test()
    expect(await screen.findByText(en.services.check.empty)).toBeVisible()
    expect(screen.queryByText("Connected")).not.toBeInTheDocument()
    await test()
    expect(await screen.findByText(VERIFIED(1))).toBeVisible()
    expect(await entry(/Figma.*Connected/)).toBeInTheDocument()
    expect(mockDiscover).toHaveBeenCalledTimes(3)
    first.unmount()
    // The result outlives the page.
    renderPage(<ExternalServicesSection />)
    expect(await screen.findByText(VERIFIED(1))).toBeVisible()
    expect(mockDiscover).toHaveBeenCalledTimes(3)
  })

  it.each<[string, Partial<ServiceConnection>]>([
    ["whose plugin is off", { suspendedBy: "plugin" }],
    [
      "its provider disabled",
      { providerRef: { kind: "integration", accountId: "disabled" } } as Partial<ServiceConnection>,
    ],
  ])("cannot switch on a leftover %s", async (_name, held) => {
    await connect({ status: "suspended", ...held })
    renderPage(<ExternalServicesSection />)
    expect(await toggle()).toBeDisabled()
  })

  it("shows the remaining plugin pause after removing the user's pause", async () => {
    install()
    await connect({
      status: "suspended",
      suspendedBy: "both",
      suspendedFromStatus: "connected",
    })
    renderPage(<ExternalServicesSection />)
    const resume = await toggle()
    expect(resume).not.toBeChecked()
    fireEvent.click(resume)
    await waitFor(() => expect(resume).toBeDisabled())
    expect(resume).not.toBeChecked()
    expect(screen.queryByRole("button", { name: "Test connection" })).not.toBeInTheDocument()
    expect(await getDb().serviceConnections.get(connection.id)).toMatchObject({
      status: "suspended",
      suspendedBy: "plugin",
    })
  })

  it("resumes only the selected connection, leaving other paused providers alone", async () => {
    install()
    await connect({ status: "suspended" })
    const table = getDb().serviceConnections
    await table.put({ ...connection, id: "sibling", providerId: "remote", status: "suspended" })
    renderPage(<ExternalServicesSection />)
    fireEvent.click(await toggle())
    await waitFor(async () => expect((await table.get(connection.id))?.status).toBe("pending"))
    expect((await table.get("sibling"))?.status).toBe("suspended")
    expect(mockDiscover).not.toHaveBeenCalled()
  })

  it("withdraws a paused provider from chat and requires a fresh test after resume", async () => {
    await connect()
    install()
    mockDiscover.mockResolvedValue({
      ...capabilities("get_context"),
      resources: [{ uri: "demo://1", name: "Document" }],
      prompts: [{ name: "review" }],
    })
    renderPage(<ExternalServicesSection />)
    await test()
    expect(await screen.findByText(VERIFIED(3))).toBeVisible()
    expect(listExternalCapabilities({ surface: "chat" })).toHaveLength(3)
    expect(getDocsProvider("mcp:server-1")).toBeDefined()
    const commands = () => listSlashCommands().map((row) => row.id)
    expect(commands()).toContain("external-mcp:server-1:review")
    fireEvent.click(await toggle())
    await waitFor(async () => expect(await toggle()).not.toBeChecked())
    expect(listExternalCapabilities({ surface: "chat" })).toEqual([])
    expect(getDocsProvider("mcp:server-1")).toBeUndefined()
    expect(commands()).not.toContain("external-mcp:server-1:review")
    fireEvent.click(await toggle())
    await screen.findByRole("button", { name: "Test connection" })
    expect(mockDiscover).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(VERIFIED(3))).not.toBeInTheDocument()
    expect(listExternalCapabilities({ surface: "chat" })).toEqual([])
    await test()
    expect(await screen.findByText(VERIFIED(3))).toBeVisible()
    expect(mockDiscover).toHaveBeenCalledTimes(2)
  })

  it("does not re-publish a connection check that completes after a manual pause", async () => {
    await connect()
    install()
    const pending = Promise.withResolvers<unknown>()
    mockDiscover.mockReturnValueOnce(pending.promise)
    renderPage(<ExternalServicesSection />)
    await test()
    await waitFor(() => expect(mockDiscover).toHaveBeenCalledTimes(1))
    fireEvent.click(await toggle())
    await waitFor(async () => expect(await toggle()).not.toBeChecked())
    await waitFor(() => expect(mockDiscover.mock.calls[0][1].aborted).toBe(true))
    await act(async () => pending.resolve(capabilities("get_context")))
    expect(listExternalCapabilities({ surface: "chat" })).toEqual([])
    expect(screen.queryByText(VERIFIED(1))).not.toBeInTheDocument()
  })

  it("cancels a pending check on unmount", async () => {
    await connect()
    install()
    mockDiscover.mockImplementation(() => new Promise(() => {}))
    const view = renderPage(<ExternalServicesSection />)
    await test()
    await waitFor(() => expect(mockDiscover).toHaveBeenCalled())
    expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled()
    view.unmount()
    expect(mockDiscover.mock.calls[0][1].aborted).toBe(true)
  })
})

it("has the same texts in both languages", () => {
  const keys = (value: object, prefix = ""): string[] =>
    Object.entries(value).flatMap(([key, item]) =>
      typeof item === "object" ? keys(item, `${prefix}${key}.`) : [`${prefix}${key}`]
    )
  expect(keys(en).sort()).toEqual(keys(zh).sort())
})
