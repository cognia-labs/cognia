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

const testMcpServer = jest.fn()
jest.mock("@/lib/mcp/discovery", () => ({
  testMcpServer: (...a: unknown[]) => testMcpServer(...a),
}))

const reviewMcpServer = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/mcp-servers", () => ({
  McpLocalNetworkApprovalRequired: class extends Error {
    constructor(readonly host: string) {
      super(host)
    }
  },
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
    serverId: "mcp_1",
    displayName: "filesystem",
    events: 12,
    failures: 1,
    failureRate: 0.083,
    connectP95Ms: 95,
    lastErrorCode: "needs-auth",
  }),
}))

jest.mock("@/lib/mcp/operations", () => ({ loadMcpServerOperations: jest.fn() }))

const useMcpServerLogsMock = jest.fn((_server?: string, _opts?: { autoRefresh?: boolean }) => ({
  logs: [{ timestamp: "2026-01-01T00:00:00.000Z", level: "error", message: "boom" }],
  lastEntry: null,
  lastError: null,
  errorCount: 1,
  isLoading: false,
}))
jest.mock("@/hooks/mcp/use-mcp-server-logs", () => ({
  mcpServerLogsHref: (s: string) => `/logs?src=mcp&module=mcp:${s}`,
  useMcpServerLogs: (server: string, opts?: { autoRefresh?: boolean }) =>
    useMcpServerLogsMock(server, opts),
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

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { McpServerDetail } from "./mcp-server-detail"
import { useMcpPanelStore } from "@/stores/mcp/mcp-panel-store"
import { isTauri } from "@/lib/tauri"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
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
  onProbeResult: jest.fn(),
  onClearProbeError: jest.fn(),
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
  useMcpPanelStore.setState({ detailSubTab: "overview" })
  reachRef.current = { available: true }
  mockOAuthRef.status = "none"
  mockOAuthRef.refetch.mockClear()
  useMcpServerLogsMock.mockClear()
  for (const fn of Object.values(handlers)) fn.mockReset()
  testMcpServer.mockReset()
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

    // Resources & Prompts sub-tab with search filter and exact copyable @mention / /mcp__ slash command
    await user.click(screen.getByTestId("mcp-subtab-rp"))
    expect(await screen.findByText("README")).toBeInTheDocument()
    expect(screen.getByText("/mcp__filesystem__summarize")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("rpSearchPlaceholder"), { target: { value: "README" } })
    expect(screen.getByText("README")).toBeInTheDocument()
    expect(screen.queryByText("/mcp__filesystem__summarize")).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("rpSearchPlaceholder"), { target: { value: "" } })
    fireEvent.click(screen.getByText("copyMention"))
    await waitFor(() =>
      expect(writeClipboardText).toHaveBeenCalledWith("@filesystem-mcp_1:file:///README.md")
    )
    fireEvent.click(screen.getByText("copyPrompt"))
    await waitFor(() =>
      expect(writeClipboardText).toHaveBeenCalledWith("/mcp__filesystem__summarize")
    )

    // Logs & Metrics sub-tab enables autoRefresh only while active
    expect(useMcpServerLogsMock).toHaveBeenLastCalledWith(
      "filesystem",
      expect.objectContaining({ autoRefresh: false })
    )
    await user.click(screen.getByTestId("mcp-subtab-logs"))
    expect(await screen.findByText("boom")).toBeInTheDocument()
    expect(useMcpServerLogsMock).toHaveBeenLastCalledWith(
      "filesystem",
      expect.objectContaining({ autoRefresh: true })
    )
    expect(screen.getByText("95ms")).toBeInTheDocument()
    expect(screen.getByText("needs-auth")).toBeInTheDocument()
    expect(useMcpPanelStore.getState().detailSubTab).toBe("logs")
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

  it("runs the shared server test as the person at this computer", async () => {
    testMcpServer.mockResolvedValue({
      ok: true,
      toolCount: 2,
      tools: [{ name: "a" }, { name: "b" }],
      resources: [],
      prompts: [],
      durationMs: 10,
    })
    renderDetail()
    fireEvent.click(screen.getByText("test"))
    await waitFor(() => expect(handlers.onProbeResult).toHaveBeenCalled())
    expect(testMcpServer).toHaveBeenCalledWith(expect.objectContaining({ id: "mcp_1" }), {
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
    expect(handlers.onProbeResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mcp_1" }),
      expect.objectContaining({ ok: true, toolCount: 2 })
    )
  })

  it("shows a failed test, and a refusal in the user's language", async () => {
    testMcpServer.mockResolvedValue({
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
    expect(screen.getByText("spawn ENOENT")).toBeInTheDocument()

    testMcpServer.mockResolvedValue({ ok: false, error: "internal", refusal: "identity-refused" })
    fireEvent.click(screen.getByText("test"))
    expect(await screen.findByText("reason.identity-refused")).toBeInTheDocument()
  })

  it("disables the test action, and names the real reason, when the shell cannot reach a sidecar", () => {
    reachRef.current = { available: false, block: "needs-desktop-shell" }
    renderDetail()

    const button = screen.getByText("test").closest("button")
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("title", "block.needs-desktop-shell")
  })

  describe("a server at a local address (M01)", () => {
    const local = (patch: Partial<McpServer> = {}) =>
      server({
        transport: "http",
        config: { url: "http://127.0.0.1:3845/mcp" },
        trust: { state: "pending" },
        ...patch,
      })
    const host = '{"host":"127.0.0.1:3845"}'

    it("names the address and trusts it only through the choice that says so", async () => {
      renderDetail({ server: local() })
      expect(screen.getByText(`localReviewTitle:${host}`)).toBeInTheDocument()
      expect(screen.getByText(`localReviewBody:${host}`)).toBeInTheDocument()

      // The header button has no room for the address, so it only leads there.
      act(() => useMcpPanelStore.setState({ detailSubTab: "tools" }))
      fireEvent.click(screen.getByText("reviewTrust"))
      expect(reviewMcpServer).not.toHaveBeenCalled()
      expect(useMcpPanelStore.getState().detailSubTab).toBe("overview")

      fireEvent.click(screen.getByText(`trustAndAllowLocal:${host}`))
      await waitFor(() =>
        expect(reviewMcpServer).toHaveBeenCalledWith("mcp_1", true, { allowLocalNetwork: true })
      )
    })

    it("asks for the address alone when the server was trusted without it", async () => {
      renderDetail({ server: local({ trust: { state: "trusted" } }) })
      expect(screen.getByText(`localAccessTitle:${host}`)).toBeInTheDocument()
      fireEvent.click(screen.getByText(`allowLocal:${host}`))
      await waitFor(() => expect(reviewMcpServer).toHaveBeenCalled())
    })

    it("asks for nothing once it is allowed", () => {
      renderDetail({
        server: local({
          trust: { state: "trusted" },
          config: { url: "http://127.0.0.1:3845/mcp", allowPrivateNetwork: true },
        }),
      })
      expect(screen.queryByTestId("mcp-detail-action-banner")).not.toBeInTheDocument()
    })
  })

  it("names the tools a package turned off while it is reviewed (M10)", () => {
    renderDetail({
      server: server({
        trust: { state: "pending" },
        managedBy: {
          pluginId: "p",
          serviceId: "s",
          providerId: "m",
          contributionId: "c",
          sourceVersion: "2",
          specFingerprint: "fp",
          declaration: {
            transport: "stdio",
            config: {},
            surfaces: ["chat"],
            disallowedTools: ["delete_file", "publish"],
          },
        },
      }),
    })
    expect(screen.getByText('packageTurnsOff:{"tools":"delete_file, publish"}')).toBeInTheDocument()
  })

  describe("a server whose service is off", () => {
    it("says why, leads to the service and is not tested", () => {
      renderDetail({
        server: server({
          managedBy: {
            pluginId: "p",
            serviceId: "design",
            providerId: "m",
            contributionId: "c",
            sourceVersion: "1",
            specFingerprint: "fp",
          },
        }),
        hold: "paused",
      })
      const banner = screen.getByTestId("mcp-detail-hold-banner")
      expect(banner).toHaveTextContent("reason.paused")
      expect(screen.getByRole("link", { name: "openServices" })).toHaveAttribute(
        "href",
        "/settings?section=services&service=design"
      )
      const button = screen.getByText("test").closest("button")
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute("title", "reason.paused")
    })

    it("offers no review and no switch while the vendor is not open (M03)", () => {
      renderDetail({
        hold: "vendor-pending",
        server: server({ enabled: false, trust: { state: "pending" } }),
      })
      expect(screen.queryByText("reviewTrust")).not.toBeInTheDocument()
      expect(screen.getByRole("switch")).toBeDisabled()
    })
  })

  it("promotes Review trust as primary CTA and banner while unreviewed", async () => {
    const { rerender } = renderDetail({ server: server({ trust: { state: "pending" } }) })
    expect(screen.getByText("reviewTitle")).toBeInTheDocument()
    const reviewButtons = screen.getAllByText("reviewTrust")
    fireEvent.click(reviewButtons[0])
    await waitFor(() =>
      expect(reviewMcpServer).toHaveBeenCalledWith("mcp_1", true, { allowLocalNetwork: false })
    )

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

  it("surfaces multi-issue action banner, cwd / allowPrivateNetwork metadata, and RP discovery errors", async () => {
    const user = userEvent.setup()
    mockOAuthRef.status = "expired"
    mockToolsState.error = "timeout reading capabilities"
    renderDetail({
      server: server({
        transport: "http",
        trust: { state: "pending" },
        config: { url: "https://api.example.com/mcp", allowPrivateNetwork: true },
      }),
      probeState: { status: "error", fingerprint: "fp", error: "401 unauthorized" },
    })

    // All three concurrent blockers appear together with every CTA.
    expect(screen.getByText('multiIssueTitle:{"count":3}')).toBeInTheDocument()
    expect(screen.getByText('issueProbeFailed:{"error":"401 unauthorized"}')).toBeInTheDocument()
    expect(screen.getByText("retryTest")).toBeInTheDocument()
    expect(screen.getByTestId("mcp-detail-private-net")).toBeInTheDocument()

    // Overflow menu exposes Re-authenticate even when Review trust holds the primary CTA.
    await user.click(screen.getByTestId("mcp-detail-more"))
    expect(await screen.findAllByText("reauthenticate")).toHaveLength(2)
    await user.keyboard("{Escape}")

    // Resources & Prompts sub-tab surfaces discovery errors instead of swallowing them.
    await user.click(screen.getByTestId("mcp-subtab-rp"))
    expect(await screen.findByTestId("mcp-rp-error")).toHaveTextContent(
      "timeout reading capabilities"
    )
    mockToolsState.error = null
  })

  it("shows stdio cwd metadata and remote OAuth scope / CIMD badges when configured", () => {
    const { rerender } = renderDetail({
      server: server({ config: { command: "npx", args: ["pkg"], cwd: "/workspace/app" } }),
    })
    expect(screen.getByTestId("mcp-detail-cwd")).toHaveTextContent("/workspace/app")

    rerender(
      <McpServerDetail
        server={server({
          transport: "http",
          origin: "project-import",
          config: {
            url: "https://api.example.com/mcp",
            scope: "read:repo",
            clientMetadataUrl: "https://client.example/.well-known/oauth-client.json",
          },
        })}
        favorite={false}
        agentStatuses={[]}
        agentStatusesLoading={false}
        {...handlers}
      />
    )
    expect(screen.getByTestId("mcp-detail-oauth-scope")).toHaveTextContent(
      'oauthScopeBadge:{"scope":"read:repo"}'
    )
    expect(screen.getByTestId("mcp-detail-cimd")).toHaveTextContent("cimdBadge")
    expect(screen.getByText(/origin\.project-import/)).toBeInTheDocument()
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
    await waitFor(() => expect(handlers.onClearProbeError).toHaveBeenCalledWith("mcp_1"))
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
