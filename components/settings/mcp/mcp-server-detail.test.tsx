/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@cognia/logging", () => ({
  loggers: { mcp: { info: jest.fn(), error: jest.fn() } },
}))

jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))

const reachRef = { current: { available: true } as { available: boolean; block?: string } }
jest.mock("@/hooks/platform/use-surface-reach", () => ({
  useSurfaceReach: () => reachRef.current,
}))

const discoverMcpServerViaSidecar = jest.fn()
jest.mock("@/lib/mcp/discovery", () => ({
  discoverMcpServerViaSidecar: (...a: unknown[]) => discoverMcpServerViaSidecar(...a),
}))

const recordMcpCapabilities = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/mcp/runtime-gateway", () => ({
  recordMcpCapabilities: (...a: unknown[]) => recordMcpCapabilities(...a),
}))

const reviewMcpServer = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/mcp-servers", () => ({
  reviewMcpServer: (...a: unknown[]) => reviewMcpServer(...a),
}))

const mcpOAuthAuthenticate = jest.fn().mockResolvedValue({ ok: true, status: "authorized" })
jest.mock("@/lib/mcp/oauth-tauri", () => ({
  mcpOAuthAuthenticate: (...a: unknown[]) => mcpOAuthAuthenticate(...a),
}))

const writeClipboardText = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/tauri/clipboard", () => ({
  writeClipboardText: (text: string) => writeClipboardText(text),
}))

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => ({
    generatedAt: 1000,
    servers: [
      {
        serverId: "mcp_1",
        displayName: "filesystem",
        events: 12,
        failures: 1,
        failureRate: 0.083,
        connectP95Ms: 95,
        lastErrorCode: "needs-auth",
      },
    ],
    sync: [],
  }),
}))

jest.mock("@/lib/mcp/operations", () => ({ loadMcpOperationsSnapshot: jest.fn() }))

jest.mock("@/hooks/mcp/use-mcp-server-logs", () => ({
  mcpServerLogsHref: (s: string) => `/logs?src=mcp&module=mcp:${s}`,
  useMcpServerLogs: () => ({
    logs: [{ timestamp: "2026-01-01T00:00:00.000Z", level: "error", message: "boom" }],
    lastEntry: null,
    lastError: null,
    errorCount: 1,
    isLoading: false,
  }),
}))

const mockToolsState = {
  tools: [{ name: "read_file" }, { name: "write_file" }],
  resources: [{ uri: "file:///README.md", name: "README", mimeType: "text/markdown" }],
  prompts: [
    {
      name: "summarize",
      description: "Summarize repo",
      arguments: [{ name: "path", required: true }],
    },
  ],
  resourceCount: 1,
  promptCount: 1,
  discoveredAt: 1000,
  loading: false,
  discovering: false,
  error: null as string | null,
  discover: jest.fn(),
  canDiscover: true,
}

jest.mock("@/hooks/mcp/use-mcp-server-tools", () => ({
  useMcpServerTools: () => mockToolsState,
}))

const mockOAuthRef = { status: "none" as string, refetch: jest.fn().mockResolvedValue(undefined) }
jest.mock("@/hooks/mcp/use-mcp-oauth-status", () => ({
  useMcpOAuthStatus: () => mockOAuthRef,
}))

jest.mock("../mcp-agent-chip-group", () => ({
  McpAgentChipGroup: () => <div data-testid="chips" />,
}))
jest.mock("./mcp-auth-button", () => ({ McpAuthButton: () => <div data-testid="auth" /> }))
jest.mock("./mcp-tool-rules-card", () => ({
  McpToolRulesCard: ({ server, embedded }: { server: { id: string }; embedded?: boolean }) => (
    <div data-testid="tool-rules" data-embedded={String(Boolean(embedded))}>
      {server.id}
    </div>
  ),
}))

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { McpServerDetail } from "./mcp-server-detail"
import { isTauri } from "@/lib/tauri"
import type { McpServer } from "@cognia/agent-config-types"

const mockIsTauri = isTauri as jest.Mock

const server = (patch: Partial<McpServer> = {}): McpServer =>
  ({
    id: "mcp_1",
    name: "filesystem",
    transport: "stdio",
    config: { command: "npx", args: ["-y", "server-filesystem"] },
    enabled: true,
    appsEnabled: {},
    trust: { state: "trusted" },
    origin: "manual",
    revision: 3,
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }) as McpServer

const handlers = {
  onManageAgents: jest.fn(),
  onToggle: jest.fn(),
  onToggleFavorite: jest.fn(),
  onEdit: jest.fn(),
  onClone: jest.fn(),
  onExport: jest.fn(),
  onDelete: jest.fn(),
}

function renderDetail(overrides: Partial<React.ComponentProps<typeof McpServerDetail>> = {}) {
  return render(
    <McpServerDetail
      server={server()}
      favorite={false}
      agentStatuses={[]}
      agentStatusesLoading={false}
      {...handlers}
      {...overrides}
    />
  )
}

beforeEach(() => {
  mockIsTauri.mockReturnValue(true)
  reachRef.current = { available: true }
  mockOAuthRef.status = "none"
  mockOAuthRef.refetch.mockClear()
  for (const fn of Object.values(handlers)) fn.mockReset()
  discoverMcpServerViaSidecar.mockReset()
  recordMcpCapabilities.mockClear()
  reviewMcpServer.mockClear()
  mcpOAuthAuthenticate.mockClear()
  writeClipboardText.mockClear()
})

describe("McpServerDetail", () => {
  it("renders Overview by default and switches cleanly across all four sub-tabs", async () => {
    const user = userEvent.setup()
    renderDetail()
    expect(screen.getByText("filesystem")).toBeInTheDocument()
    expect(screen.getAllByText("npx -y server-filesystem").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByTestId("chips")).toBeInTheDocument()
    expect(screen.getByTestId("auth")).toBeInTheDocument()

    // Tools & Rules sub-tab
    await user.click(screen.getByTestId("mcp-subtab-tools"))
    const rules = await screen.findByTestId("tool-rules")
    expect(rules).toHaveTextContent("mcp_1")
    expect(rules).toHaveAttribute("data-embedded", "true")

    // Resources & Prompts sub-tab with exact copyable @mention and /mcp__ slash command
    await user.click(screen.getByTestId("mcp-subtab-rp"))
    expect(await screen.findByText("README")).toBeInTheDocument()
    expect(screen.getByText("/mcp__filesystem__summarize")).toBeInTheDocument()
    fireEvent.click(screen.getByText("copyMention"))
    await waitFor(() =>
      expect(writeClipboardText).toHaveBeenCalledWith("@filesystem-mcp_1:file:///README.md")
    )
    fireEvent.click(screen.getByText("copyPrompt"))
    await waitFor(() =>
      expect(writeClipboardText).toHaveBeenCalledWith("/mcp__filesystem__summarize")
    )

    // Logs & Metrics sub-tab
    await user.click(screen.getByTestId("mcp-subtab-logs"))
    expect(await screen.findByText("boom")).toBeInTheDocument()
    expect(screen.getByText("95ms")).toBeInTheDocument()
    expect(screen.getByText("needs-auth")).toBeInTheDocument()
  })

  it("shows the SDK namespace alongside a different display name", () => {
    renderDetail({ server: server({ displayName: "Filesystem" }) })
    expect(screen.getByText("Filesystem")).toBeInTheDocument()
    expect(screen.getByText(/filesystem · npx -y server-filesystem/)).toBeInTheDocument()
  })

  it("routes enable switch, Edit, Manage Agents, and overflow menu actions to the caller", async () => {
    const user = userEvent.setup()
    renderDetail()
    fireEvent.click(screen.getByRole("switch"))
    expect(handlers.onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: "mcp_1" }), false)

    fireEvent.click(screen.getByText("edit"))
    expect(handlers.onEdit).toHaveBeenCalledWith("mcp_1")

    fireEvent.click(screen.getByTestId("mcp-manage-all-agents"))
    expect(handlers.onManageAgents).toHaveBeenCalled()

    await user.click(screen.getByTestId("mcp-detail-more"))
    await user.click(await screen.findByText('export:{"name":"filesystem"}'))
    expect(handlers.onExport).toHaveBeenCalled()

    await user.click(screen.getByTestId("mcp-detail-more"))
    await user.click(await screen.findByText('delete:{"name":"filesystem"}'))
    expect(handlers.onDelete).toHaveBeenCalled()
  })

  it("stores a successful test's tools so the switches populate", async () => {
    discoverMcpServerViaSidecar.mockResolvedValue({
      ok: true,
      toolCount: 2,
      tools: [{ name: "a" }, { name: "b" }],
      resources: [],
      prompts: [],
      durationMs: 10,
    })
    renderDetail()
    fireEvent.click(screen.getByText("test"))
    await waitFor(() => expect(recordMcpCapabilities).toHaveBeenCalled())
    expect(recordMcpCapabilities.mock.calls[0][1]).toMatchObject({
      tools: [{ name: "a" }, { name: "b" }],
    })
  })

  it("does not cache anything from a failed test", async () => {
    discoverMcpServerViaSidecar.mockResolvedValue({
      ok: false,
      toolCount: 0,
      tools: [],
      resources: [],
      prompts: [],
      error: "spawn ENOENT",
      durationMs: 1,
    })
    renderDetail()
    fireEvent.click(screen.getByText("test"))
    await waitFor(() => expect(screen.getByText("failed")).toBeInTheDocument())
    expect(recordMcpCapabilities).not.toHaveBeenCalled()
  })

  it("disables the test action, and names the real reason, when the shell cannot reach a sidecar", () => {
    reachRef.current = { available: false, block: "needs-desktop-shell" }
    renderDetail()

    const button = screen.getByText("test").closest("button")
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("title", "block.needs-desktop-shell")
  })

  it("promotes Review trust as primary CTA and banner while unreviewed", async () => {
    const { rerender } = renderDetail({ server: server({ trust: { state: "pending" } }) })
    expect(screen.getByText("reviewTitle")).toBeInTheDocument()
    const reviewButtons = screen.getAllByText("reviewTrust")
    fireEvent.click(reviewButtons[0])
    await waitFor(() => expect(reviewMcpServer).toHaveBeenCalledWith("mcp_1", true))

    rerender(
      <McpServerDetail
        server={server()}
        favorite={false}
        agentStatuses={[]}
        agentStatusesLoading={false}
        {...handlers}
      />
    )
    expect(screen.queryByText("reviewTitle")).not.toBeInTheDocument()
  })

  it("promotes Re-authenticate when a trusted remote server's OAuth token is expired", async () => {
    mockOAuthRef.status = "expired"
    renderDetail({
      server: server({ transport: "http", config: { url: "https://api.example.com/mcp" } }),
    })
    expect(screen.getByText("oauthExpiredBadge")).toBeInTheDocument()
    const reauthButtons = screen.getAllByText("reauthenticate")
    fireEvent.click(reauthButtons[0])
    await waitFor(() => expect(mcpOAuthAuthenticate).toHaveBeenCalled())
  })

  it("copies the server as JSON and as an install command", async () => {
    renderDetail()
    fireEvent.click(screen.getByText("copyJson"))
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalled())
    expect(JSON.parse(writeClipboardText.mock.calls[0][0])).toHaveProperty(
      "mcpServers.filesystem.command",
      "npx"
    )

    fireEvent.click(screen.getByText("copyCommand"))
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledTimes(2))
    expect(writeClipboardText.mock.calls[1][0]).toBe(
      "claude mcp add filesystem -- npx -y server-filesystem"
    )
  })

  it("offers JSON only when a command would discard OAuth scopes", async () => {
    renderDetail({
      server: server({
        name: "treg",
        transport: "http",
        config: { url: "https://x/mcp", scope: "treg:catalog" },
      }),
    })
    const command = screen.getByRole("button", { name: "copyCommand" })
    expect(command).toBeDisabled()
    expect(screen.getByText("scopeRequiresJson")).toBeVisible()
    fireEvent.click(command)
    expect(writeClipboardText).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "copyJson" }))
    await waitFor(() => expect(writeClipboardText).toHaveBeenCalledTimes(1))
    expect(JSON.parse(writeClipboardText.mock.calls[0][0])).toHaveProperty(
      "mcpServers.treg.scope",
      "treg:catalog"
    )
  })
})
