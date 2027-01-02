/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@cognia/logging", () => ({
  loggers: { mcp: { info: jest.fn(), error: jest.fn() }, native: { child: () => ({}) } },
}))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))

// Faithful useLiveQuery stand-in: returns undefined on first render, resolves
// the querier async, and retains the stale previous value across dep changes —
// exactly the real dexie-react-hooks semantics the editor-host race depends on.
jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (querier: () => unknown, deps: unknown[]) => {
      const [value, setValue] = React.useState<unknown>(undefined)
      React.useEffect(() => {
        let active = true
        Promise.resolve(querier()).then((v) => {
          if (active) setValue(v)
        })
        return () => {
          active = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})

jest.mock("@/lib/db/mcp-servers", () => ({
  createMcpServer: jest.fn().mockResolvedValue({ id: "mcp_new" }),
  updateMcpServer: jest.fn().mockResolvedValue(undefined),
  deleteMcpServer: jest.fn().mockResolvedValue(undefined),
  getMcpServer: jest.fn().mockResolvedValue(undefined),
  listMcpServers: jest.fn().mockResolvedValue([]),
}))
jest.mock("@/lib/mcp/presets", () => ({ applyPresetFields: jest.fn(() => ({})) }))
jest.mock("./server-seed", () => ({ blankServerSeed: jest.fn().mockResolvedValue({}) }))

const mockRefreshAgentStatuses = jest.fn()
const mockAgentStatusRef: {
  statuses: Array<{
    agent: { id: string; writable: boolean }
    exists: boolean
    parseError?: string
  }>
  drift: Record<string, { missing: string[]; unmanaged: string[] }>
} = { statuses: [], drift: {} }

jest.mock("@/hooks/agent/use-agent-status", () => ({
  hasProjectionDrift: (info?: { missing: string[] }) => (info?.missing.length ?? 0) > 0,
  refreshAgentStatuses: () => mockRefreshAgentStatuses(),
  useAgentStatuses: () => ({
    statuses: mockAgentStatusRef.statuses,
    drift: mockAgentStatusRef.drift,
    loading: false,
    projectedCount: {},
    projectedNames: {},
    refresh: mockRefreshAgentStatuses,
  }),
}))

jest.mock("./mcp-my-servers-tab", () => ({
  McpMyServersTab: () => <div data-testid="t-servers" />,
}))
jest.mock("./mcp-preset-grid", () => ({
  McpPresetGrid: ({
    existingNames,
    onPresetSelected,
    onOpenWorkspaceImport,
  }: {
    existingNames: string[]
    onPresetSelected: (p: unknown, v: Record<string, string>) => void
    onOpenWorkspaceImport?: () => void
  }) => (
    <div data-testid="t-presets" data-existing={JSON.stringify(existingNames)}>
      <button
        onClick={() =>
          onPresetSelected({ id: "treg", name: "Treg", transport: "http", auth: "oauth" }, {})
        }
      >
        pick-oauth
      </button>
      <button onClick={() => onPresetSelected({ id: "custom" }, {})}>pick-custom</button>
      <button
        onClick={() =>
          onPresetSelected(
            {
              id: "github",
              name: "GitHub",
              transport: "stdio",
              defaultDisallowedTools: ["dangerous_tool"],
            },
            {}
          )
        }
      >
        pick-real
      </button>
      {onOpenWorkspaceImport && (
        <button onClick={onOpenWorkspaceImport}>open-workspace-import</button>
      )}
    </div>
  ),
}))
jest.mock("./mcp-health-tab", () => ({ McpHealthTab: () => <div data-testid="t-health" /> }))
jest.mock("../mcp-import-dialog", () => ({
  McpImportDialog: ({ open, initialAgent }: { open?: boolean; initialAgent?: string | null }) => (
    <div data-testid="t-import" data-open={String(Boolean(open))} data-agent={initialAgent ?? ""} />
  ),
}))
jest.mock("./mcp-transfer-dialog", () => ({
  McpTransferDialog: () => <div data-testid="t-transfer" />,
}))
jest.mock("./mcp-export-dialog", () => ({
  McpExportDialog: () => <div data-testid="t-export" />,
}))
jest.mock("../mcp-agent-status-bar", () => ({
  McpAgentStatusBar: () => <div data-testid="t-agents" />,
}))
jest.mock("../mcp-drift-banner", () => ({
  McpDriftBanner: ({ onImportAgent }: { onImportAgent?: (id: string) => void }) => (
    <div data-testid="t-drift">
      <button onClick={() => onImportAgent?.("cursor")}>drift-import-cursor</button>
    </div>
  ),
}))
jest.mock("@/components/settings/common/related-sections-strip", () => ({
  RelatedSectionsStrip: () => <div />,
  CLAUDE_CODE_RELATED: [],
}))
jest.mock("./mcp-server-editor", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    McpServerEditor: ({
      initial,
      onSave,
      onCancel,
    }: {
      initial: { config: Record<string, unknown> }
      onSave: (d: unknown) => void
      onCancel: () => void
    }) => {
      const [seeded] = React.useState(initial)
      return (
        <div data-testid="server-editor" data-seeded={JSON.stringify(seeded.config)}>
          <button
            onClick={() =>
              onSave({
                name: "new",
                transport: "stdio",
                config: { command: "c" },
                enabled: true,
                appsEnabled: {},
              })
            }
          >
            do-save
          </button>
          <button onClick={onCancel}>do-cancel</button>
        </div>
      )
    },
  }
})

import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import { McpPanel } from "./mcp-panel"
import { useMcpPanelStore } from "@/stores/mcp/mcp-panel-store"
import {
  createMcpServer,
  updateMcpServer,
  deleteMcpServer,
  getMcpServer,
  listMcpServers,
} from "@/lib/db/mcp-servers"

const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: TooltipProvider })

beforeEach(() => {
  ;(createMcpServer as jest.Mock).mockClear()
  ;(updateMcpServer as jest.Mock).mockClear()
  ;(deleteMcpServer as jest.Mock).mockClear()
  mockRefreshAgentStatuses.mockClear()
  mockAgentStatusRef.statuses = []
  mockAgentStatusRef.drift = {}
  ;(createMcpServer as jest.Mock).mockResolvedValue({ id: "mcp_new" })
  ;(getMcpServer as jest.Mock).mockReset().mockResolvedValue(undefined)
  ;(listMcpServers as jest.Mock).mockReset().mockResolvedValue([])
  useMcpPanelStore.setState({
    activeTab: "my-servers",
    editorTarget: null,
    deleteTarget: null,
    detailServerId: null,
    importOpen: false,
    importAgent: null,
    transferOpen: false,
    exportTarget: null,
    search: "",
  })
})

async function renderReadyPanel() {
  await act(async () => {
    render(<McpPanel />)
  })
}

describe("McpPanel", () => {
  it("renders the four tabs with server count and the My Servers tab by default", async () => {
    await renderReadyPanel()
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "myServers0",
      "presets",
      "agents",
      "health",
    ])
    expect(screen.getByRole("tablist", { name: "label" })).toBeInTheDocument()
    expect(screen.getByTestId("panel-tab-my-servers")).toHaveAttribute("data-state", "active")
    expect(screen.getByTestId("t-servers")).toBeInTheDocument()
  })

  it("badges the Agent Sync tab when writable detected agents have missing servers", async () => {
    mockAgentStatusRef.statuses = [{ agent: { id: "cursor", writable: true }, exists: true }]
    mockAgentStatusRef.drift = { cursor: { missing: ["github"], unmanaged: [] } }
    await renderReadyPanel()
    expect(screen.getByTestId("panel-tab-agents")).toHaveTextContent('driftBadge:{"count":1}')
  })

  it("does not badge the Agent Sync tab for the user's own unmanaged entries", async () => {
    mockAgentStatusRef.statuses = [{ agent: { id: "cursor", writable: true }, exists: true }]
    mockAgentStatusRef.drift = { cursor: { missing: [], unmanaged: ["own-server"] } }
    await renderReadyPanel()
    expect(screen.getByTestId("panel-tab-agents")).not.toHaveTextContent("driftBadge")
  })

  it("draws Add server split primary button last in the header and routes creation menu items", async () => {
    const user = userEvent.setup()
    await renderReadyPanel()
    const strip = screen.getByTestId("feature-header-actions")
    const split = strip.lastElementChild as HTMLElement
    expect(split).toHaveAttribute("data-slot", "feature-header-primary-split")
    const add = within(split).getByTestId("mcp-add-server")
    expect(add).toHaveTextContent("addServer")
    fireEvent.click(add)
    await waitFor(() => expect(useMcpPanelStore.getState().editorTarget).not.toBeNull())
    act(() => useMcpPanelStore.getState().closeEditor())

    // Split dropdown opens creation/import actions cleanly.
    await user.click(screen.getByTestId("mcp-add-server-menu"))
    await user.click(await screen.findByTestId("mcp-open-transfer"))
    expect(useMcpPanelStore.getState().transferOpen).toBe(true)

    await user.click(screen.getByTestId("mcp-add-server-menu"))
    await user.click(await screen.findByTestId("mcp-open-import"))
    expect(useMcpPanelStore.getState().importOpen).toBe(true)
    expect(screen.getByTestId("t-import")).toHaveAttribute("data-open", "true")
  })

  it("routes Export all and Refresh agents from the header overflow menu", async () => {
    const user = userEvent.setup()
    ;(listMcpServers as jest.Mock).mockResolvedValue([{ name: "a", enabled: true }])
    await renderReadyPanel()

    const overflow = screen
      .getByTestId("feature-header-actions")
      .querySelector('[data-slot="feature-header-overflow"]') as HTMLElement
    await user.click(overflow)
    await user.click(await screen.findByTestId("mcp-open-export"))
    expect(useMcpPanelStore.getState().exportTarget).toEqual({ serverIds: [] })

    await user.click(overflow)
    await user.click(await screen.findByTestId("mcp-refresh-agents"))
    expect(mockRefreshAgentStatuses).toHaveBeenCalled()
  })

  it("disables Export all in the overflow menu while nothing is configured", async () => {
    const user = userEvent.setup()
    await renderReadyPanel()
    const overflow = screen
      .getByTestId("feature-header-actions")
      .querySelector('[data-slot="feature-header-overflow"]') as HTMLElement
    await user.click(overflow)
    expect(await screen.findByTestId("mcp-open-export")).toHaveAttribute("aria-disabled", "true")
  })

  it("swaps the tab body without ever mounting two tabs at once", async () => {
    render(<McpPanel />)
    await userEvent.setup().click(screen.getByText("presets"))
    expect(await screen.findByTestId("t-presets")).toBeInTheDocument()
    expect(screen.queryByTestId("t-servers")).not.toBeInTheDocument()
  })

  it("renders Drift Banner above Agent Status Bar on the Agents tab and wires unmanaged import", async () => {
    useMcpPanelStore.setState({ activeTab: "agents" })
    await renderReadyPanel()
    const drift = screen.getByTestId("t-drift")
    const agents = screen.getByTestId("t-agents")
    expect(drift.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(screen.getByText("drift-import-cursor"))
    expect(useMcpPanelStore.getState().importOpen).toBe(true)
    expect(useMcpPanelStore.getState().importAgent).toBe("cursor")
  })

  it("switches to the health tab", async () => {
    render(<McpPanel />)
    await userEvent.setup().click(screen.getByText("health"))
    expect(await screen.findByTestId("t-health")).toBeInTheDocument()
  })

  it("reports how many servers are enabled", async () => {
    ;(listMcpServers as jest.Mock).mockResolvedValue([
      { name: "a", enabled: true },
      { name: "b", enabled: false },
    ])
    render(<McpPanel />)
    await waitFor(() =>
      expect(screen.getByTestId("mcp-panel-counts")).toHaveTextContent(
        'counts:{"enabled":1,"total":2}'
      )
    )
  })

  it("opens the editor sheet when an editor target is set", async () => {
    useMcpPanelStore.setState({ editorTarget: { mode: "create" } })
    await renderReadyPanel()
    expect(screen.getByTestId("server-editor")).toBeInTheDocument()
  })

  it("opens the delete dialog when a delete target is set", async () => {
    useMcpPanelStore.setState({ deleteTarget: { serverId: "a", name: "alpha" } })
    await renderReadyPanel()
    expect(screen.getByText('body:{"name":"alpha"}')).toBeInTheDocument()
  })

  it("says what deleting a managed server means before it happens", async () => {
    useMcpPanelStore.setState({ deleteTarget: { serverId: "a", name: "alpha", managed: true } })
    await renderReadyPanel()
    expect(screen.getByText('managedBody:{"name":"alpha"}')).toBeInTheDocument()
  })

  it("creates a server from a real preset and returns to My Servers", async () => {
    useMcpPanelStore.setState({ activeTab: "presets" })
    render(<McpPanel />)
    fireEvent.click(screen.getByText("pick-real"))
    await waitFor(() => expect(createMcpServer as jest.Mock).toHaveBeenCalled())
    expect((createMcpServer as jest.Mock).mock.calls[0][0]).toMatchObject({
      name: "github",
      transport: "stdio",
      disallowedTools: ["dangerous_tool"],
    })
    await waitFor(() => expect(useMcpPanelStore.getState().activeTab).toBe("my-servers"))
  })

  it("opens the disabled OAuth server for explicit authorization", async () => {
    useMcpPanelStore.setState({
      activeTab: "presets",
      search: "github",
      statusFilter: "enabled",
      trustFilter: "trusted",
      transportFilter: "stdio",
    })
    render(<McpPanel />)
    fireEvent.click(await screen.findByRole("button", { name: "pick-oauth" }))
    await waitFor(() => expect(useMcpPanelStore.getState().detailServerId).toBe("mcp_new"))
    expect(useMcpPanelStore.getState()).toMatchObject({
      activeTab: "my-servers",
      search: "",
      statusFilter: "all",
      trustFilter: "all",
      transportFilter: "all",
    })
    expect(createMcpServer).toHaveBeenCalledWith(
      expect.objectContaining({ name: "treg", enabled: false })
    )
  })

  it("feeds the existing server names (lowercased) into the preset grid", async () => {
    ;(listMcpServers as jest.Mock).mockResolvedValue([{ name: "GitHub" }, { name: "Slack" }])
    useMcpPanelStore.setState({ activeTab: "presets" })
    render(<McpPanel />)
    const grid = await screen.findByTestId("t-presets")
    await waitFor(() =>
      expect(JSON.parse(grid.dataset.existing ?? "[]")).toEqual(["github", "slack"])
    )
  })

  it("opens a seeded create editor for the custom preset", async () => {
    useMcpPanelStore.setState({ activeTab: "presets" })
    render(<McpPanel />)
    fireEvent.click(screen.getByText("pick-custom"))
    await waitFor(() =>
      expect(useMcpPanelStore.getState().editorTarget).toMatchObject({ mode: "create" })
    )
    expect(createMcpServer as jest.Mock).not.toHaveBeenCalled()
  })

  it("creates a server when the editor host saves in create mode", async () => {
    useMcpPanelStore.setState({ editorTarget: { mode: "create" } })
    render(<McpPanel />)
    fireEvent.click(screen.getByText("do-save"))
    await waitFor(() => expect(createMcpServer as jest.Mock).toHaveBeenCalled())
  })

  it("updates a server when the editor host saves in edit mode", async () => {
    ;(getMcpServer as jest.Mock).mockResolvedValue({
      id: "srv1",
      name: "old",
      transport: "stdio",
      config: { command: "c" },
      enabled: true,
      appsEnabled: {},
    })
    useMcpPanelStore.setState({ editorTarget: { mode: "edit", serverId: "srv1" } })
    render(<McpPanel />)
    fireEvent.click(await screen.findByText("do-save"))
    await waitFor(() =>
      expect(updateMcpServer as jest.Mock).toHaveBeenCalledWith("srv1", expect.any(Object))
    )
  })

  it("does not mount the editor before the edited row resolves", async () => {
    ;(getMcpServer as jest.Mock).mockReturnValue(new Promise(() => {}))
    useMcpPanelStore.setState({ editorTarget: { mode: "edit", serverId: "srv1" } })
    await renderReadyPanel()
    expect(screen.queryByTestId("server-editor")).not.toBeInTheDocument()
  })

  it("seeds the editor with the loaded row config in edit mode", async () => {
    ;(getMcpServer as jest.Mock).mockResolvedValue({
      id: "srv1",
      name: "fs",
      transport: "stdio",
      config: { command: "npx", args: ["-y", "pkg"] },
      enabled: true,
      appsEnabled: {},
    })
    useMcpPanelStore.setState({ editorTarget: { mode: "edit", serverId: "srv1" } })
    render(<McpPanel />)
    const editor = await screen.findByTestId("server-editor")
    expect(JSON.parse(editor.dataset.seeded ?? "{}")).toEqual({
      command: "npx",
      args: ["-y", "pkg"],
    })
  })

  it("re-seeds from the new row (not the stale one) when switching edited servers", async () => {
    const rows: Record<string, unknown> = {
      srv1: { id: "srv1", name: "a", transport: "stdio", config: { command: "aaa" } },
      srv2: { id: "srv2", name: "b", transport: "stdio", config: { command: "bbb" } },
    }
    ;(getMcpServer as jest.Mock).mockImplementation((id: string) => Promise.resolve(rows[id]))
    useMcpPanelStore.setState({ editorTarget: { mode: "edit", serverId: "srv1" } })
    render(<McpPanel />)
    await screen.findByTestId("server-editor")

    act(() => {
      useMcpPanelStore.setState({ editorTarget: { mode: "edit", serverId: "srv2" } })
    })
    await waitFor(() => {
      const editor = screen.getByTestId("server-editor")
      expect(JSON.parse(editor.dataset.seeded ?? "{}")).toEqual({ command: "bbb" })
    })
  })

  it("deletes a server when the delete dialog confirms", async () => {
    useMcpPanelStore.setState({ deleteTarget: { serverId: "a", name: "alpha" } })
    render(<McpPanel />)
    fireEvent.click(screen.getByText("confirm"))
    await waitFor(() => expect(deleteMcpServer as jest.Mock).toHaveBeenCalledWith("a"))
  })
})
