/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { count?: number }) =>
    key === "services.check.verified" ? `${key}:${values?.count}` : key,
  useFormatter: () => ({ dateTime: String }),
}))
jest.mock("@/lib/plugin/api/use-plugin-translations", () => ({
  usePluginTranslations: () => (key: string) => key,
}))
jest.mock("./connections-panel", () => ({
  ConnectionsPanel: () => <section aria-label="Host connections" />,
}))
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
jest.mock("@/lib/mcp/credentials", () => ({ resolveMcpSecrets: async (value: unknown) => value }))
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
jest.mock("@/lib/external-services/providers/browser", () => ({
  connectBrowserSite: jest.fn(async () => undefined),
}))

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { McpServer } from "@cognia/agent-config-types"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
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
import { connectBrowserSite } from "@/lib/external-services/providers/browser"
import { ExternalServicesSection } from "./external-services-section"

const mockedConnectBrowserSite = jest.mocked(connectBrowserSite)

describe("ExternalServicesSection", () => {
  const restore = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restore()
    mockedConnectBrowserSite.mockClear()
    mockDiscover.mockReset()
    __resetExternalServiceCatalogForTesting()
    __resetManagedMcpChatSurfacesForTesting()
    await getDb().mcpServers.put(mockServer)
    await getDb().serviceConnections.put(connection)
  })
  const install = () =>
    registerExternalServices("figma", [
      {
        id: "figma",
        label: "Figma",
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

  it("keeps imported APIs in their own section", async () => {
    registerExternalServices("user", [
      {
        id: "openapi:1",
        label: "Notes",
        fallbackPolicy: "never",
        providers: [
          {
            id: "openapi",
            kind: "openapi",
            contributionId: "import-1",
            priority: 1,
            surfaces: ["chat"],
          },
        ],
      },
    ])
    await getDb().serviceConnections.put({
      ...connection,
      id: "api-1",
      pluginId: "gone",
      accountLabel: "Leftover API",
      providerRef: { kind: "openapi", accountId: "a", importId: "import-1" },
    })
    render(<ExternalServicesSection />)
    expect(await screen.findByText("Figma Desktop")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "import.button" })).toBeInTheDocument()
    expect(screen.queryByText("Notes")).not.toBeInTheDocument()
    expect(screen.queryByText("Leftover API")).not.toBeInTheDocument()
  })

  it("calls audited discovery only on request, recovering from a failure without counting denied tools", async () => {
    install()
    mockDiscover
      .mockRejectedValueOnce(new Error("test fixture offline"))
      .mockResolvedValueOnce({
        ok: true,
        tools: [{ name: "blocked" }],
        prompts: [],
        resources: [],
        durationMs: 2,
      })
      .mockResolvedValueOnce({
        ok: true,
        tools: [{ name: "get_context" }, { name: "blocked" }],
        prompts: [],
        resources: [],
        durationMs: 2,
      })
    render(<ExternalServicesSection />)
    expect(mockDiscover).not.toHaveBeenCalled()
    expect(screen.queryByText("status.connected")).not.toBeInTheDocument()
    const test = () => fireEvent.click(screen.getByRole("button", { name: "services.action.test" }))
    await screen.findByRole("button", { name: "services.action.test" })
    test()
    expect(await screen.findByText("services.check.failed")).toBeVisible()
    expect(mockDiscover).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "mcp-discover" }),
      expect.any(AbortSignal)
    )
    test()
    expect(await screen.findByText("services.check.empty")).toBeVisible()
    expect(screen.queryByText("status.connected")).not.toBeInTheDocument()
    test()
    expect(await screen.findByText("services.check.verified:1")).toBeVisible()
    expect(screen.getAllByText("status.connected")).toHaveLength(2)
    expect(mockDiscover).toHaveBeenCalledTimes(3)
    const second = render(<ExternalServicesSection />)
    await waitFor(() => expect(screen.getAllByText("services.check.verified:1")).toHaveLength(2))
    expect(mockDiscover).toHaveBeenCalledTimes(3)
    second.unmount()
  })

  it("keeps a lifecycle-suspended orphan unavailable until its plugin resumes", async () => {
    await getDb().serviceConnections.update(connection.id, {
      status: "suspended",
      suspendedBy: "plugin",
    })
    render(<ExternalServicesSection />)
    expect(await screen.findByRole("button", { name: "actions.resume" })).toBeDisabled()
  })

  it("leaves a disabled integration account under the control of its provider", async () => {
    await getDb().serviceConnections.update(connection.id, {
      status: "suspended",
      providerRef: { kind: "integration", accountId: "disabled" },
    })
    render(<ExternalServicesSection />)
    expect(await screen.findByRole("button", { name: "actions.resume" })).toBeDisabled()
  })

  it("shows the remaining plugin pause after removing the user's pause", async () => {
    install()
    await getDb().serviceConnections.update(connection.id, {
      status: "suspended",
      suspendedBy: "both",
      suspendedFromStatus: "connected",
    })
    render(<ExternalServicesSection />)
    const resume = await screen.findByRole("button", { name: "actions.resume" })
    fireEvent.click(resume)
    await waitFor(() => expect(resume).toBeDisabled())
    expect(screen.queryByRole("button", { name: "services.action.test" })).not.toBeInTheDocument()
    expect(await getDb().serviceConnections.get(connection.id)).toMatchObject({
      status: "suspended",
      suspendedBy: "plugin",
    })
  })

  it("resumes only the selected connection, leaving other paused providers alone", async () => {
    install()
    const table = getDb().serviceConnections
    await table.update(connection.id, { status: "suspended" })
    await table.put({ ...connection, id: "sibling", providerId: "remote", status: "suspended" })
    render(<ExternalServicesSection />)
    const region = screen.getByRole("region", { name: "services.title" })
    fireEvent.click(await within(region).findByRole("button", { name: "actions.resume" }))
    await waitFor(async () => expect((await table.get(connection.id))?.status).toBe("pending"))
    expect((await table.get("sibling"))?.status).toBe("suspended")
    expect(mockDiscover).not.toHaveBeenCalled()
  })

  it("withdraws a paused provider from chat and requires a fresh test after resume", async () => {
    install()
    mockDiscover.mockResolvedValue({
      ok: true,
      tools: [{ name: "get_context" }],
      resources: [{ uri: "demo://1", name: "Document" }],
      prompts: [{ name: "review" }],
      durationMs: 1,
    })
    render(<ExternalServicesSection />)
    const click = async (name: string) =>
      fireEvent.click(await screen.findByRole("button", { name }))
    await click("services.action.test")
    expect(await screen.findByText("services.check.verified:3")).toBeVisible()
    expect(listExternalCapabilities({ surface: "chat" })).toHaveLength(3)
    expect(getDocsProvider("mcp:server-1")).toBeDefined()
    const commands = () => listSlashCommands().map((row) => row.id)
    expect(commands()).toContain("external-mcp:server-1:review")
    await click("actions.pause")
    await screen.findByRole("button", { name: "actions.resume" })
    expect(listExternalCapabilities({ surface: "chat" })).toEqual([])
    expect(getDocsProvider("mcp:server-1")).toBeUndefined()
    expect(commands()).not.toContain("external-mcp:server-1:review")
    await click("actions.resume")
    await screen.findByRole("button", { name: "services.action.test" })
    expect(mockDiscover).toHaveBeenCalledTimes(1)
    expect(screen.queryByText("services.check.verified:3")).not.toBeInTheDocument()
    expect(listExternalCapabilities({ surface: "chat" })).toEqual([])
    await click("services.action.test")
    expect(await screen.findByText("services.check.verified:3")).toBeVisible()
    expect(mockDiscover).toHaveBeenCalledTimes(2)
  })

  it("does not re-publish a connection check that completes after a manual pause", async () => {
    install()
    const pending = Promise.withResolvers<unknown>()
    mockDiscover.mockReturnValueOnce(pending.promise)
    render(<ExternalServicesSection />)
    fireEvent.click(await screen.findByRole("button", { name: "services.action.test" }))
    await waitFor(() => expect(mockDiscover).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole("button", { name: "actions.pause" }))
    await screen.findByRole("button", { name: "actions.resume" })
    await waitFor(() => expect(mockDiscover.mock.calls[0][1].aborted).toBe(true))
    await act(async () =>
      pending.resolve({ ok: true, tools: [{ name: "get_context" }], prompts: [], resources: [] })
    )
    expect(listExternalCapabilities({ surface: "chat" })).toEqual([])
    expect(screen.queryByText("services.check.verified:1")).not.toBeInTheDocument()
  })

  it("cancels a pending check on unmount", async () => {
    install()
    mockDiscover.mockImplementation(() => new Promise(() => {}))
    const view = render(<ExternalServicesSection />)
    fireEvent.click(await screen.findByRole("button", { name: "services.action.test" }))
    await waitFor(() => expect(mockDiscover).toHaveBeenCalled())
    expect(screen.getByRole("button", { name: "services.action.test" })).toBeDisabled()
    view.unmount()
    expect(mockDiscover.mock.calls[0][1].aborted).toBe(true)
  })

  it("keeps websites out of the leftovers of removed plugins", async () => {
    await getDb().serviceConnections.put({
      ...connection,
      id: "site-1",
      pluginId: "user",
      serviceId: "website:site-1",
      providerId: "browser",
      accountLabel: "Shop",
      providerRef: {
        kind: "browser",
        profileId: "prof",
        workspaceId: "external-service:site-1",
        allowedDomains: ["shop.test"],
        allowUploads: false,
      },
    })
    render(<ExternalServicesSection />)
    const websites = await screen.findByRole("region", { name: "section" })
    expect(within(websites).getByText("Shop")).toBeInTheDocument()
    const leftovers = await screen.findByRole("region", { name: "orphans.title" })
    expect(within(leftovers).queryByText("Shop")).not.toBeInTheDocument()
  })

  it("renders provider, risk surfaces, and lifecycle flow", async () => {
    render(<ExternalServicesSection />)
    expect(await screen.findByText("Figma Desktop")).toBeInTheDocument()
    expect(screen.getByText("surface.chat")).toBeInTheDocument()
    expect(screen.getByText("flow.install")).toBeInTheDocument()
    expect(screen.getByText("flow.manage")).toBeInTheDocument()
    expect(screen.getByRole("region", { name: "Host connections" })).toBeInTheDocument()
  })

  it("creates a generic website connection from reviewed domains", async () => {
    render(<ExternalServicesSection />)
    fireEvent.click(screen.getByText("website.connect"))
    fireEvent.change(screen.getByLabelText("website.name"), { target: { value: "Example" } })
    fireEvent.change(screen.getByLabelText("website.domains"), {
      target: { value: "example.com" },
    })
    fireEvent.change(screen.getByLabelText("website.loginUrl"), {
      target: { value: "https://example.com/login" },
    })
    fireEvent.click(screen.getByText("actions.create"))
    await waitFor(() =>
      expect(mockedConnectBrowserSite).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Example",
          domains: ["example.com"],
          loginStartUrl: "https://example.com/login",
        })
      )
    )
  })
})
