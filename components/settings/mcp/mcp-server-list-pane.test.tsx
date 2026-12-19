/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("./mcp-server-list", () => ({
  McpServerList: ({
    servers,
    showCheckboxes,
  }: {
    servers: { id: string }[]
    showCheckboxes?: boolean
  }) => (
    <div data-testid="server-list" data-checkboxes={String(Boolean(showCheckboxes))}>
      {servers.length}
    </div>
  ),
}))

import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { McpServerListPane } from "./mcp-server-list-pane"
import { useMcpPanelStore } from "@/stores/mcp/mcp-panel-store"
import type { McpServer } from "@cognia/agent-config-types"

const server = (id: string): McpServer =>
  ({
    id,
    name: id,
    transport: "stdio",
    config: { command: "x" },
    enabled: true,
    appsEnabled: {},
    createdAt: 0,
    updatedAt: 0,
  }) as McpServer

const handlers = {
  onSetDensity: jest.fn(),
  onSetGroupBy: jest.fn(),
  onSetMultiSelectMode: jest.fn(),
  onOpen: jest.fn(),
  onToggleSelect: jest.fn(),
  onToggleSelectAll: jest.fn(),
  onToggleFavorite: jest.fn(),
  onToggle: jest.fn(),
  onCreate: jest.fn(),
  onEdit: jest.fn(),
  onClone: jest.fn(),
  onExport: jest.fn(),
  onDelete: jest.fn(),
  onBrowsePresets: jest.fn(),
}

function renderPane(overrides: Partial<React.ComponentProps<typeof McpServerListPane>> = {}) {
  return render(
    <McpServerListPane
      servers={[server("a")]}
      totalCount={1}
      density="comfortable"
      groupBy="none"
      selection={new Set()}
      activeId={null}
      isFavorite={() => false}
      toolCounts={new Map()}
      deniedToolCounts={new Map()}
      {...handlers}
      {...overrides}
    />
  )
}

beforeEach(() => {
  for (const fn of Object.values(handlers)) fn.mockReset()
  useMcpPanelStore.setState({
    search: "",
    transportFilter: "all",
    statusFilter: "all",
    trustFilter: "all",
    filterSheetOpen: false,
  })
})

describe("McpServerListPane", () => {
  it("renders the list and quick status chips when servers are visible", () => {
    renderPane()
    expect(screen.getByTestId("server-list")).toHaveTextContent("1")
    expect(screen.getByTestId("mcp-quick-chips")).toBeInTheDocument()
  })

  it("writes the search box back to the store and clears via inline X or Escape", () => {
    renderPane()
    const input = screen.getByLabelText("searchPlaceholder")
    fireEvent.change(input, { target: { value: "git" } })
    expect(useMcpPanelStore.getState().search).toBe("git")

    fireEvent.click(screen.getByTestId("mcp-rail-clear-search"))
    expect(useMcpPanelStore.getState().search).toBe("")

    fireEvent.change(input, { target: { value: "fs" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(useMcpPanelStore.getState().search).toBe("")
  })

  it("exits multi-select mode on Escape outside inputs", () => {
    renderPane({ multiSelectMode: true })
    fireEvent.keyDown(screen.getByTestId("mcp-server-list-pane"), { key: "Escape" })
    expect(handlers.onSetMultiSelectMode).toHaveBeenCalledWith(false)
  })

  it("keeps quick chip aria-pressed consistent with transportFilter and clears transportFilter on click", () => {
    useMcpPanelStore.setState({ transportFilter: "http", statusFilter: "enabled" })
    renderPane()
    expect(screen.getByTestId("mcp-filter-count")).toHaveTextContent("2")
    expect(screen.getByTestId("mcp-chip-all")).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("mcp-chip-enabled")).toHaveAttribute("aria-pressed", "false")

    fireEvent.click(screen.getByTestId("mcp-chip-enabled"))
    expect(useMcpPanelStore.getState().transportFilter).toBe("all")
    expect(useMcpPanelStore.getState().statusFilter).toBe("enabled")

    fireEvent.click(screen.getByTestId("mcp-chip-all"))
    expect(useMcpPanelStore.getState().statusFilter).toBe("all")
    fireEvent.click(screen.getByLabelText("filters"))
    expect(useMcpPanelStore.getState().filterSheetOpen).toBe(true)
  })

  it("reports the picked density and group-by from the view options menu", async () => {
    const user = userEvent.setup()
    renderPane()
    await user.click(screen.getByTestId("mcp-rail-view-menu"))
    await user.click(await screen.findByText("compact"))
    expect(handlers.onSetDensity).toHaveBeenCalledWith("compact")

    await user.click(screen.getByTestId("mcp-rail-view-menu"))
    await user.click(await screen.findByText("groupTransport"))
    expect(handlers.onSetGroupBy).toHaveBeenCalledWith("transport")
  })

  it("shows the first-run empty state when nothing is configured", () => {
    renderPane({ servers: [], totalCount: 0 })
    expect(screen.getByText("empty")).toBeInTheDocument()
    fireEvent.click(screen.getByText("emptyBrowsePresets"))
    expect(handlers.onBrowsePresets).toHaveBeenCalled()
  })

  it("distinguishes 'no match' from 'nothing configured'", () => {
    useMcpPanelStore.setState({ search: "zzz" })
    renderPane({ servers: [], totalCount: 4 })
    expect(screen.getByText("noMatch")).toBeInTheDocument()
    expect(screen.queryByText("empty")).not.toBeInTheDocument()
  })

  it("clears the filters from the no-match state", () => {
    useMcpPanelStore.setState({ search: "zzz", statusFilter: "enabled" })
    renderPane({ servers: [], totalCount: 4 })
    fireEvent.click(screen.getByText("clearFilters"))
    expect(useMcpPanelStore.getState().search).toBe("")
    expect(useMcpPanelStore.getState().statusFilter).toBe("all")
  })

  it("hides the clear-filters link when nothing is filtered", () => {
    renderPane({ servers: [], totalCount: 4 })
    expect(screen.queryByText("clearFilters")).not.toBeInTheDocument()
  })

  it("hides checkboxes by default and reveals select-all bar in multi-select mode", () => {
    const { rerender } = renderPane()
    expect(screen.queryByTestId("mcp-multi-select-bar")).not.toBeInTheDocument()
    expect(screen.getByTestId("server-list")).toHaveAttribute("data-checkboxes", "false")

    rerender(
      <McpServerListPane
        servers={[server("a")]}
        totalCount={1}
        density="comfortable"
        groupBy="none"
        selection={new Set()}
        multiSelectMode
        activeId={null}
        isFavorite={() => false}
        toolCounts={new Map()}
        deniedToolCounts={new Map()}
        {...handlers}
      />
    )
    expect(screen.getByTestId("server-list")).toHaveAttribute("data-checkboxes", "true")
    expect(screen.getByText('selectAll:{"count":1}')).toBeInTheDocument()

    rerender(
      <McpServerListPane
        servers={[server("a")]}
        totalCount={1}
        density="comfortable"
        groupBy="none"
        selection={new Set(["a"])}
        multiSelectMode
        activeId={null}
        isFavorite={() => false}
        toolCounts={new Map()}
        deniedToolCounts={new Map()}
        {...handlers}
      />
    )
    expect(screen.getByText("clearSelection")).toBeInTheDocument()
  })

  it("renders batch connectivity check button and flips to cancel while testingBatch is true", () => {
    const onTestEnabled = jest.fn()
    const onCancelTest = jest.fn()
    const { rerender } = renderPane({
      canBatchTest: true,
      testingBatch: false,
      onTestEnabled,
      onCancelTest,
    })

    const btn = screen.getByTestId("mcp-batch-test-btn")
    expect(btn).toBeEnabled()
    fireEvent.click(btn)
    expect(onTestEnabled).toHaveBeenCalledTimes(1)

    rerender(
      <McpServerListPane
        servers={[server("a")]}
        totalCount={1}
        density="comfortable"
        groupBy="none"
        selection={new Set()}
        activeId={null}
        isFavorite={() => false}
        toolCounts={new Map()}
        deniedToolCounts={new Map()}
        canBatchTest={true}
        testingBatch={true}
        onTestEnabled={onTestEnabled}
        onCancelTest={onCancelTest}
        {...handlers}
      />
    )
    fireEvent.click(screen.getByTestId("mcp-batch-test-btn"))
    expect(onCancelTest).toHaveBeenCalledTimes(1)
  })
})
