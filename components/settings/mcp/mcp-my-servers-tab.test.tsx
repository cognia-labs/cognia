/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

let mockServers: unknown[] | undefined = []
let mockCapabilities: unknown[] = []
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (querier: () => unknown) => querier(),
}))

jest.mock("@/lib/db/mcp-servers", () => ({
  listMcpServers: () => mockServers,
  updateMcpServer: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ mcpCapabilityCache: { toArray: () => mockCapabilities } }),
}))

jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))

jest.mock("@cognia/logging", () => {
  const make = (): Record<string, unknown> => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    child: () => make(),
  })
  return {
    loggers: new Proxy({}, { get: () => make() }),
  }
})

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))

jest.mock("@/hooks/ui/use-mobile", () => ({ useIsMobile: () => false }))
jest.mock("@/hooks/agent/use-agent-status", () => ({
  useAgentStatuses: () => ({ statuses: [], drift: {}, loading: false }),
}))

const testMock = jest.fn()
jest.mock("@/lib/mcp/discovery", () => ({
  testMcpServer: (...args: unknown[]) => testMock(...args),
}))
let mockHolds: ReadonlyMap<string, string> | undefined = new Map()
jest.mock("@/lib/db/external-services", () => ({ loadManagedMcpHolds: () => mockHolds }))
jest.mock("@/hooks/platform/use-surface-reach", () => ({
  useSurfaceReach: () => ({ available: true, reason: null }),
}))

jest.mock("./mcp-batch-actions-bar", () => ({
  McpBatchActionsBar: () => <div data-testid="batch" />,
}))
jest.mock("./mcp-filter-sheet", () => ({
  McpFilterSheet: () => <div data-testid="filter-sheet" />,
}))
jest.mock("./mcp-server-detail", () => ({
  McpServerDetail: ({ server }: { server: { id: string } }) => (
    <div data-testid="server-detail">{server.id}</div>
  ),
}))
jest.mock("./mcp-server-list", () => ({
  McpServerList: ({
    servers,
    onToggle,
    onOpen,
    toolCounts,
    deniedToolCounts,
    probeStates,
  }: {
    servers: { id: string }[]
    onToggle: (s: unknown, enabled: boolean) => void
    onOpen: (id: string) => void
    toolCounts: ReadonlyMap<string, number>
    deniedToolCounts: ReadonlyMap<string, number>
    probeStates?: ReadonlyMap<string, { status: string }>
  }) => (
    <div
      data-testid="server-list"
      data-tools={JSON.stringify([...toolCounts])}
      data-denied={JSON.stringify([...deniedToolCounts])}
      data-probes={JSON.stringify(
        probeStates ? [...probeStates].map(([id, st]) => [id, st.status]) : []
      )}
    >
      {servers.length}
      <button onClick={() => onToggle(servers[0], false)}>toggle-first</button>
      <button onClick={() => onOpen(servers[servers.length - 1].id)}>open-last</button>
    </div>
  ),
}))
jest.mock("./server-seed", () => ({
  blankServerSeed: jest.fn().mockResolvedValue({
    name: "",
    transport: "stdio",
    config: {},
    enabled: true,
    appsEnabled: {},
  }),
}))

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { McpMyServersTab } from "./mcp-my-servers-tab"
import { useMcpPanelStore } from "@/stores/mcp/mcp-panel-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { updateMcpServer } from "@/lib/db/mcp-servers"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { McpServer } from "@cognia/agent-config-types"

const server = (id: string, patch: Partial<McpServer> = {}): McpServer =>
  ({
    id,
    name: id,
    transport: "stdio",
    config: { command: "x" },
    enabled: true,
    appsEnabled: {},
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }) as McpServer

beforeEach(() => {
  mockServers = []
  mockCapabilities = []
  mockHolds = new Map()
  useMcpPanelStore.setState({
    activeTab: "my-servers",
    search: "",
    transportFilter: "all",
    statusFilter: "all",
    trustFilter: "all",
    selection: new Set(),
    multiSelectMode: false,
    editorTarget: null,
    detailServerId: null,
    exportTarget: null,
  })
  useSettingsStore.setState({
    settings: { mcpPanel: { view: "grid", groupBy: "none", favorites: [] } } as never,
    save: jest.fn().mockResolvedValue(undefined),
  })
})

describe("McpMyServersTab", () => {
  it("keeps the requested disabled server selected while the first live query resolves", () => {
    mockServers = undefined
    useMcpPanelStore.setState({ detailServerId: "treg" })
    const { rerender } = render(<McpMyServersTab />)
    mockServers = [server("first"), server("treg", { transport: "http", enabled: false })]
    rerender(<McpMyServersTab />)
    expect(screen.getByText("treg")).toBeVisible()
    expect(useMcpPanelStore.getState().detailServerId).toBe("treg")
  })

  it("shows the empty state with no servers", () => {
    render(<McpMyServersTab />)
    expect(screen.getByText("empty")).toBeInTheDocument()
    expect(screen.queryByTestId("server-list")).not.toBeInTheDocument()
  })

  it("switches to the presets tab from the empty-state CTA", () => {
    render(<McpMyServersTab />)
    fireEvent.click(screen.getByText("emptyBrowsePresets"))
    expect(useMcpPanelStore.getState().activeTab).toBe("presets")
  })

  it("opens the create editor from the empty-state Add button", async () => {
    render(<McpMyServersTab />)
    fireEvent.click(screen.getByText("addServer"))
    await waitFor(() =>
      expect(useMcpPanelStore.getState().editorTarget).toMatchObject({ mode: "create" })
    )
  })

  it("enables on-demand multi-select from the rail view menu and toggles select-all", async () => {
    const user = userEvent.setup()
    mockServers = [server("a"), server("b")]
    render(<McpMyServersTab />)

    expect(screen.queryByTestId("mcp-multi-select-bar")).not.toBeInTheDocument()
    await user.click(screen.getByTestId("mcp-rail-view-menu"))
    await user.click(await screen.findByTestId("mcp-toggle-multi-select"))

    expect(screen.getByTestId("mcp-multi-select-bar")).toBeInTheDocument()
    fireEvent.click(screen.getByText('selectAll:{"count":2}'))
    expect(useMcpPanelStore.getState().selection).toEqual(new Set(["a", "b"]))
    fireEvent.click(screen.getByText("clearSelection"))
    expect(useMcpPanelStore.getState().selection.size).toBe(0)
  })

  it("filters via the quick status chips including attention (pending, legacy, blocked, probe error)", () => {
    mockServers = [
      server("a", { enabled: true, trust: { state: "trusted" } }),
      server("b", { enabled: false, trust: { state: "pending" } }),
      server("c", { enabled: true }), // legacy unreviewed
      server("d", { enabled: false, trust: { state: "blocked" } }),
    ]
    render(<McpMyServersTab />)
    expect(screen.getByTestId("server-list")).toHaveTextContent("4")

    fireEvent.click(screen.getByTestId("mcp-chip-enabled"))
    expect(screen.getByTestId("server-list")).toHaveTextContent("2")

    fireEvent.click(screen.getByTestId("mcp-chip-review"))
    expect(screen.getByTestId("server-list")).toHaveTextContent("3")

    fireEvent.click(screen.getByTestId("mcp-chip-all"))
    expect(screen.getByTestId("server-list")).toHaveTextContent("4")
  })

  it("renders the list when servers exist", () => {
    mockServers = [server("a"), server("b")]
    render(<McpMyServersTab />)
    expect(screen.getByTestId("server-list")).toHaveTextContent("2")
  })

  it("shows the no-match state when filters exclude everything", () => {
    mockServers = [server("a")]
    useMcpPanelStore.setState({ search: "zzz" })
    render(<McpMyServersTab />)
    expect(screen.getByText("noMatch")).toBeInTheDocument()
  })

  it("matches the display name as well as the SDK namespace when searching", () => {
    mockServers = [server("a", { displayName: "Filesystem" })]
    useMcpPanelStore.setState({ search: "filesys" })
    render(<McpMyServersTab />)
    expect(screen.getByTestId("server-list")).toHaveTextContent("1")
  })

  it("persists the compact density from the rail view options menu", async () => {
    const user = userEvent.setup()
    const save = jest.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: { mcpPanel: { view: "grid", groupBy: "none", favorites: [] } } as never,
      save,
    })
    mockServers = [server("a")]
    render(<McpMyServersTab />)
    await user.click(screen.getByTestId("mcp-rail-view-menu"))
    await user.click(await screen.findByText("compact"))
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        mcpPanel: { view: "list", groupBy: "none", favorites: [] },
      })
    )
  })

  it("toggles a server's enabled state through the list callback", async () => {
    mockServers = [server("a")]
    render(<McpMyServersTab />)
    fireEvent.click(screen.getByText("toggle-first"))
    await waitFor(() => expect(updateMcpServer).toHaveBeenCalledWith("a", { enabled: false }))
  })

  it("opens the filter sheet from the Filters trigger", () => {
    mockServers = [server("a")]
    render(<McpMyServersTab />)
    fireEvent.click(screen.getByLabelText("filters"))
    expect(useMcpPanelStore.getState().filterSheetOpen).toBe(true)
  })

  it("shows an active-filter count badge only when a non-default axis is set", () => {
    mockServers = [server("a")]
    render(<McpMyServersTab />)
    expect(screen.queryByTestId("mcp-filter-count")).not.toBeInTheDocument()
    act(() => useMcpPanelStore.setState({ transportFilter: "http", statusFilter: "disabled" }))
    expect(screen.getByTestId("mcp-filter-count")).toHaveTextContent("2")
  })

  it("auto-selects the first visible server for the detail pane", async () => {
    mockServers = [server("a"), server("b")]
    render(<McpMyServersTab />)
    await waitFor(() => expect(screen.getByTestId("server-detail")).toHaveTextContent("a"))
  })

  it("moves the detail pane off a server the filters just hid", async () => {
    mockServers = [server("a"), server("b")]
    render(<McpMyServersTab />)
    fireEvent.click(screen.getByText("open-last"))
    await waitFor(() => expect(screen.getByTestId("server-detail")).toHaveTextContent("b"))

    act(() => useMcpPanelStore.setState({ search: "a" }))
    await waitFor(() => expect(screen.getByTestId("server-detail")).toHaveTextContent("a"))
  })

  it("filters by review state and legacy rows", () => {
    mockServers = [
      server("a", { trust: { state: "trusted" } }),
      server("b", { trust: { state: "pending" } }),
    ]
    useMcpPanelStore.setState({ trustFilter: "pending" })
    render(<McpMyServersTab />)
    expect(screen.getByTestId("server-list")).toHaveTextContent("1")
  })

  it("treats a pre-governance row as unreviewed for the trust filter", () => {
    mockServers = [server("a")]
    useMcpPanelStore.setState({ trustFilter: "legacy" })
    render(<McpMyServersTab />)
    expect(screen.getByTestId("server-list")).toHaveTextContent("1")
  })

  it("finds a server by a tool it provides", () => {
    mockServers = [server("a"), server("b")]
    mockCapabilities = [{ serverId: "b", updatedAt: 1, tools: [{ name: "create_issue" }] }]
    useMcpPanelStore.setState({ search: "create_issue" })
    render(<McpMyServersTab />)
    expect(screen.getByTestId("server-list")).toHaveTextContent("1")
  })

  it("derives per-server tool counts from the freshest capability row", () => {
    mockServers = [server("a"), server("b")]
    mockCapabilities = [
      { serverId: "a", updatedAt: 1, tools: [{ name: "stale_only" }] },
      { serverId: "a", updatedAt: 2, tools: [{ name: "read_file" }, { name: "write_file" }] },
    ]
    render(<McpMyServersTab />)
    const list = screen.getByTestId("server-list")
    expect(JSON.parse(list.dataset.tools ?? "[]")).toEqual([["a", 2]])
    expect(JSON.parse(list.dataset.denied ?? "[]")).toEqual([["a", 0]])
  })

  it("counts tools denied by an exact rule and by a pattern", () => {
    mockServers = [
      server("a", { disallowedTools: ["read_file"], disallowedToolPatterns: ["write_*"] }),
    ]
    mockCapabilities = [
      {
        serverId: "a",
        updatedAt: 1,
        tools: [{ name: "read_file" }, { name: "write_file" }, { name: "list_dir" }],
      },
    ]
    render(<McpMyServersTab />)
    expect(JSON.parse(screen.getByTestId("server-list").dataset.denied ?? "[]")).toEqual([["a", 2]])
  })

  it("runs batch connectivity checks on enabled visible servers", async () => {
    testMock.mockReset().mockResolvedValue({
      ok: true,
      toolCount: 2,
      tools: [{ name: "ping" }, { name: "pong" }],
      resources: [],
      prompts: [],
      durationMs: 20,
    })
    mockServers = [server("a", { enabled: true }), server("b", { enabled: false })]
    render(<McpMyServersTab />)

    fireEvent.click(screen.getByTestId("mcp-batch-test-btn"))
    await waitFor(() => expect(testMock).toHaveBeenCalledTimes(1))
    expect(testMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a" }),
      expect.objectContaining({
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        signal: expect.any(AbortSignal),
      })
    )
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("server-list").dataset.probes ?? "[]")).toEqual([
        ["a", "ok"],
      ])
    )
  })

  it("ignores synchronous rapid double-clicks on batch connectivity check while a probe is starting", async () => {
    let resolveProbe!: (v: unknown) => void
    testMock.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve
        })
    )
    mockServers = [server("a", { enabled: true })]
    render(<McpMyServersTab />)

    const btn = screen.getByTestId("mcp-batch-test-btn")
    act(() => {
      btn.click()
      btn.click()
    })
    await waitFor(() => expect(testMock).toHaveBeenCalledTimes(1))
    resolveProbe({
      ok: true,
      toolCount: 1,
      tools: [{ name: "ping" }],
      resources: [],
      prompts: [],
      durationMs: 5,
    })
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("server-list").dataset.probes ?? "[]")).toEqual([
        ["a", "ok"],
      ])
    )
    expect(testMock).toHaveBeenCalledTimes(1)
  })

  // M04: a paused service's server is still enabled and trusted in its own row.
  describe("servers whose service is off", () => {
    beforeEach(() => {
      testMock.mockReset().mockResolvedValue({ ok: true, toolCount: 1, durationMs: 1 })
    })

    it("leaves them out of the batch test", async () => {
      mockServers = [server("free"), server("paused")]
      mockHolds = new Map([["paused", "paused"]])
      render(<McpMyServersTab />)
      fireEvent.click(screen.getByTestId("mcp-batch-test-btn"))
      await waitFor(() => expect(testMock).toHaveBeenCalledTimes(1))
      expect(testMock.mock.calls[0][0]).toMatchObject({ id: "free" })
      await waitFor(() =>
        expect(JSON.parse(screen.getByTestId("server-list").dataset.probes ?? "[]")).toEqual([
          ["free", "ok"],
        ])
      )
    })

    it("tests nothing when they are all there is, or before they are known", () => {
      mockServers = [server("paused")]
      mockHolds = new Map([["paused", "paused"]])
      const { unmount } = render(<McpMyServersTab />)
      expect(screen.getByTestId("mcp-batch-test-btn")).toBeDisabled()
      unmount()
      mockHolds = undefined
      render(<McpMyServersTab />)
      expect(screen.getByTestId("mcp-batch-test-btn")).toBeDisabled()
    })

    it("drops the result of one that was paused during its test", async () => {
      const answer = Promise.withResolvers<unknown>()
      testMock.mockReset().mockReturnValue(answer.promise)
      mockServers = [server("a")]
      const view = render(<McpMyServersTab />)
      fireEvent.click(screen.getByTestId("mcp-batch-test-btn"))
      await waitFor(() => expect(testMock).toHaveBeenCalledTimes(1))
      mockHolds = new Map([["a", "paused"]])
      view.rerender(<McpMyServersTab />)
      await act(async () => answer.resolve({ ok: true, toolCount: 1, durationMs: 1 }))
      mockHolds = new Map()
      view.rerender(<McpMyServersTab />)
      expect(screen.getByTestId("server-list").dataset.probes).toBe("[]")
    })

    it("does not ask for a review the vendor makes pointless", () => {
      mockServers = [
        server("mine", { trust: { state: "pending" } }),
        server("remote", { trust: { state: "pending" } }),
      ]
      mockHolds = new Map([["remote", "vendor-pending"]])
      useMcpPanelStore.setState({ trustFilter: "needs-review" })
      render(<McpMyServersTab />)
      expect(screen.getByTestId("server-list")).toHaveTextContent("1")
      expect(screen.getByTestId("mcp-chip-review")).toHaveTextContent('"count":1')
    })
  })
})
