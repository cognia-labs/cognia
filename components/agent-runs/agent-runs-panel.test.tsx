import { fireEvent, render, screen, within } from "@testing-library/react"

import { AgentRunsPanel } from "./agent-runs-panel"
import {
  COCKPIT_STATUS_GROUPS,
  buildCockpitFacets,
  type CockpitFilter,
} from "@/lib/execution/cockpit-model"
import type { AttentionItem } from "@/lib/attention/types"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"

// Namespace-aware so the status pill (which scopes to `agentRuns.status`)
// renders a distinguishable label instead of colliding with the filter chips.
jest.mock("next-intl", () => ({
  useFormatter: () => ({ relativeTime: () => "5 minutes ago" }),
  useNow: () => new Date(),
  useTranslations: (namespace?: string) => (key: string, values?: Record<string, unknown>) => {
    const full = namespace === "agentRuns.status" ? `status.${key}` : key
    return values ? `${full}:${JSON.stringify(values)}` : full
  },
}))

let cockpit: Record<string, unknown>
jest.mock("@/hooks/agent-runs/use-agent-runs", () => ({
  useExecutionCockpit: (options: unknown) => {
    lastOptions = options
    return cockpit
  },
}))
let lastOptions: unknown

jest.mock("@/hooks/agent-runs/use-agent-run-actions", () => ({
  useRunControlActions: () => ({ pendingRowId: null, can: () => false, dispatch: jest.fn() }),
}))

jest.mock("./run-detail-pane", () => ({
  RunDetailPane: ({ row }: { row: UnifiedExecutionRow }) => (
    <div data-testid="detail">
      {row.rowId}
      <input aria-label="draft" />
    </div>
  ),
}))

let compact = false
jest.mock("@/hooks/ui/use-compact-layout", () => ({
  useCompactLayout: () => compact,
}))
let tablet = false
jest.mock("@/hooks/ui/use-breakpoint", () => ({
  ...jest.requireActual("@/hooks/ui/use-breakpoint"),
  useBreakpoint: () => (compact ? "mobile" : tablet ? "tablet" : "desktop"),
}))

let attention: AttentionItem[] = []
jest.mock("@/hooks/attention/use-attention", () => ({
  useAttentionItems: () => attention,
}))
jest.mock("@/components/attention/attention-panel", () => ({
  AttentionRows: ({
    items,
    highlightedFleetSessionId,
  }: {
    items: AttentionItem[]
    highlightedFleetSessionId?: string
  }) => (
    <ul data-testid="attention-rows" data-highlighted={highlightedFleetSessionId}>
      {items.map((item) => (
        <li key={item.id}>{item.title}</li>
      ))}
    </ul>
  ),
}))

// The real one is a Drawer below `md`; the point under test is which surface
// the detail lands in, not vaul's animation.
jest.mock("@/components/shared/responsive-detail-sheet", () => ({
  ResponsiveDetailSheet: ({
    open,
    onOpenChange,
    title,
    children,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    title: string
    children: React.ReactNode
  }) =>
    open ? (
      <div data-testid="detail-drawer" data-title={title}>
        <button data-testid="detail-drawer-close" onClick={() => onOpenChange(false)} />
        {children}
      </div>
    ) : null,
}))

function row(over: Partial<UnifiedExecutionRow> = {}): UnifiedExecutionRow {
  return {
    rowId: "journal:run-1",
    source: "journal",
    nativeId: "run-1",
    kind: "agent-turn",
    label: "Chat run",
    status: "running",
    startedAt: Date.now(),
    runId: "run-1",
    cancellable: false,
    ...over,
  }
}

function state(over: Record<string, unknown> = {}) {
  return {
    rows: [row()],
    allRows: [row()],
    statusTotal: 1,
    statusCounts: { running: 1, waiting: 0, failed: 0, finished: 0 },
    kindTotal: 1,
    kindCounts: { chat: 1 },
    isLoading: false,
    hasMore: false,
    loadMore: jest.fn(),
    ...over,
  }
}

/**
 * The cockpit state as the REAL model would answer it, so a case can assert
 * the chips against the list rather than against a hand-written record that
 * cannot disagree with anything.
 */
function fromJournal(allRows: UnifiedExecutionRow[], filter: CockpitFilter = {}) {
  return {
    ...buildCockpitFacets(allRows, filter),
    allRows,
    isLoading: false,
    hasMore: false,
    loadMore: jest.fn(),
  }
}

beforeEach(() => {
  cockpit = state()
  lastOptions = undefined
  compact = false
  tablet = false
  attention = []
})

describe("AgentRunsPanel", () => {
  it("lists runs with their status and kind", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    const list = screen.getByRole("list", { name: "title" })
    expect(within(list).getByText("Chat run")).toBeInTheDocument()
    const item = within(list).getByRole("button", { name: /Chat run/ })
    expect(item).toHaveTextContent("status.running · kind.agentTurn · 5 minutes ago")
  })

  /** The whole point of the rewrite: kinds the old view model could not carry. */
  it("renders a delegation and a background job like any other run", () => {
    const rows = [
      row({ rowId: "journal:d", nativeId: "d", runId: "d", kind: "delegation", label: "Deleg" }),
      row({ rowId: "journal:j", nativeId: "j", runId: "j", kind: "job", label: "Job" }),
    ]
    cockpit = state({ rows, allRows: rows })
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    // Scoped to the list: the kind dropdown offers every filter kind too.
    const list = screen.getByRole("list", { name: "title" })
    expect(within(list).getByRole("button", { name: /Deleg.*kind\.delegation/ })).toBeVisible()
    expect(within(list).getByRole("button", { name: /Job.*kind\.job/ })).toBeVisible()
  })

  it("lists a delegation's attempts under the delegation, indented", () => {
    const rows = [
      row({
        rowId: "journal:attempt",
        nativeId: "attempt",
        runId: "attempt",
        kind: "job",
        label: "Attempt 1/2 · agent",
        parentRunId: "delegation",
      }),
      row({
        rowId: "journal:delegation",
        nativeId: "delegation",
        runId: "delegation",
        kind: "delegation",
        label: "Fix it",
      }),
    ]
    cockpit = state({ rows, allRows: rows })
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    const list = screen.getByRole("list", { name: "title" })
    const items = within(list)
      .getAllByText(/Fix it|Attempt 1\/2/)
      .map((label) => label.closest("[data-depth]")!)
    expect(items.map((item) => item.getAttribute("data-depth"))).toEqual(["0", "1"])
    expect(items[0]).toHaveTextContent("kind.delegation")
    expect((items[1] as HTMLElement).style.paddingLeft).toBe("1.75rem")
  })

  /** A scheduler row's `kind` is an arbitrary product string. */
  it("never renders a raw taskType as a label", () => {
    const scheduled = row({
      rowId: "scheduled:x",
      source: "scheduled",
      nativeId: "x",
      runId: undefined,
      kind: "some-product-task-type",
      label: "Nightly backup",
    })
    cockpit = state({ rows: [scheduled], allRows: [scheduled] })
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    const list = screen.getByRole("list", { name: "title" })
    expect(list).toHaveTextContent("kind.scheduled")
    expect(screen.queryByText("some-product-task-type")).not.toBeInTheDocument()
  })

  it("passes the selected status group and kind down to the query", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} statusGroup="failed" filterKind="team" />)
    expect(lastOptions).toEqual({ statusGroup: "failed", kind: "team" })
  })

  it("asks for everything when both filters are 'all'", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} statusGroup="all" filterKind="all" />)
    expect(lastOptions).toEqual({})
  })

  it("reports the status counts on the filter chips", () => {
    cockpit = state({ statusCounts: { running: 2, waiting: 1, failed: 3, finished: 0 } })
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.getByRole("radio", { name: /filters\.failed/ })).toHaveTextContent("3")
  })

  it("filters from the rail, under the console header the other pages have", () => {
    const onStatusGroup = jest.fn()
    render(
      <AgentRunsPanel
        onSelect={jest.fn()}
        onStatusGroup={onStatusGroup}
        onFilterKind={jest.fn()}
        statusGroup="failed"
      />
    )
    const header = screen.getByTestId("agent-runs-header")
    expect(header).toHaveAttribute("data-variant", "management")
    expect(header).toHaveTextContent('summary:{"total":1,"live":1}')
    const rail = screen.getByTestId("run-list-pane")
    const status = within(rail).getByRole("radiogroup", { name: "filters.statusLabel" })
    expect(within(status).getByRole("radio", { name: /filters\.failed/ })).toBeChecked()
    expect(within(rail).getByLabelText("filters.kindLabel")).toBeInTheDocument()
    fireEvent.click(within(status).getByRole("radio", { name: /filters\.waiting/ }))
    // Pressing the pressed one again releases the axis.
    fireEvent.click(within(status).getByRole("radio", { name: /filters\.failed/ }))
    expect(onStatusGroup.mock.calls).toEqual([["waiting"], ["all"]])
  })

  it("selects by RUN id so an IM card's deep link resolves", () => {
    const onSelect = jest.fn()
    render(<AgentRunsPanel onSelect={onSelect} />)
    fireEvent.click(screen.getByRole("button", { name: /Chat run/ }))
    expect(onSelect).toHaveBeenCalledWith("run-1")
  })

  it("opens the detail pane for a run selected by its execution id", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} selectedId="run-1" />)
    expect(screen.getByTestId("detail")).toHaveTextContent("journal:run-1")
  })

  /** A run filtered out of the list is still openable when deep-linked. */
  it("resolves a deep link against the unfiltered list", () => {
    const hidden = row({ rowId: "journal:hidden", nativeId: "hidden", runId: "hidden" })
    cockpit = state({ rows: [], allRows: [hidden] })
    render(<AgentRunsPanel onSelect={jest.fn()} selectedId="hidden" statusGroup="failed" />)
    expect(screen.getByTestId("detail")).toHaveTextContent("journal:hidden")
  })

  it("opens a directly fetched run that is outside the loaded pages", () => {
    const older = row({
      rowId: "journal:older",
      nativeId: "older",
      runId: "older",
      label: "Older run",
    })
    cockpit = state({ rows: [], allRows: [], selectedRow: older, hasMore: true })

    render(<AgentRunsPanel onSelect={jest.fn()} selectedId="older" />)

    expect(screen.getByTestId("detail")).toHaveTextContent("journal:older")
  })

  /** The row changes from the live turn's to the journal's; the run does not. */
  it("keeps what was typed when the selected run's live turn ends (O10)", () => {
    const live = row({ rowId: "broker:leg-1", source: "broker", nativeId: "leg-1" })
    cockpit = state({ rows: [live], allRows: [live] })
    const { rerender } = render(<AgentRunsPanel onSelect={jest.fn()} selectedId="run-1" />)
    expect(screen.getByTestId("detail")).toHaveTextContent("broker:leg-1")
    fireEvent.change(screen.getByLabelText("draft"), { target: { value: "use pnpm" } })

    cockpit = state()
    rerender(<AgentRunsPanel onSelect={jest.fn()} selectedId="run-1" />)
    expect(screen.getByTestId("detail")).toHaveTextContent("journal:run-1")
    expect(screen.getByLabelText("draft")).toHaveValue("use pnpm")
  })

  it("prompts instead of rendering a detail pane when nothing is selected", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.queryByTestId("detail")).not.toBeInTheDocument()
    expect(screen.getByText("detail.selectPrompt")).toBeInTheDocument()
  })

  it("offers Load more only when a source filled its page", () => {
    const loadMore = jest.fn()
    const { rerender } = render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.queryByText("loadMore")).not.toBeInTheDocument()

    cockpit = state({ hasMore: true, loadMore })
    rerender(<AgentRunsPanel onSelect={jest.fn()} />)
    fireEvent.click(screen.getByText("loadMore"))
    expect(loadMore).toHaveBeenCalled()
  })

  /**
   * "No runs match these filters" is only honest when the reader owns a
   * control that would widen the view. A host that PINS an axis renders none,
   * so an empty Squad reads "No runs yet" instead of sending the reader
   * looking for a knob that is not on the page.
   */
  it("blames a filter only when the reader can release one", () => {
    cockpit = state({ rows: [], allRows: [] })
    const { rerender } = render(<AgentRunsPanel onSelect={jest.fn()} />)
    const said = () => screen.getByTestId("agent-runs-empty").textContent
    expect(said()).toBe("empty")

    cockpit = state({ rows: [], allRows: [row()] })
    rerender(<AgentRunsPanel onSelect={jest.fn()} statusGroup="failed" onStatusGroup={jest.fn()} />)
    expect(said()).toBe("emptyFiltered")

    // Same empty list, but the kind is pinned by the host and has no control.
    rerender(<AgentRunsPanel onSelect={jest.fn()} filterKind="team" />)
    expect(said()).toBe("empty")
  })

  /** "Select a run" beside an empty list asks for something nobody can do. */
  it("explains an empty journal in the detail pane instead of asking for a selection", () => {
    cockpit = state({ rows: [], allRows: [] })
    const { rerender } = render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.getByTestId("agent-runs-detail-prompt")).toHaveTextContent("detail.emptyPrompt")

    cockpit = state({ rows: [], allRows: [row()] })
    rerender(<AgentRunsPanel onSelect={jest.fn()} statusGroup="failed" onStatusGroup={jest.fn()} />)
    expect(screen.getByTestId("agent-runs-detail-prompt")).toHaveTextContent(
      "detail.filteredPrompt"
    )

    // Still loading: the list is not known to be empty yet.
    cockpit = state({ rows: [], allRows: [], isLoading: true })
    rerender(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.getByTestId("agent-runs-detail-prompt")).toHaveTextContent("detail.selectPrompt")
  })

  /** A dropdown that shows a value it will not let you change is a lie. */
  it("renders the kind control only where it is one", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} filterKind="team" />)
    expect(screen.queryByLabelText("filters.kindLabel")).not.toBeInTheDocument()

    render(<AgentRunsPanel onSelect={jest.fn()} filterKind="team" onFilterKind={jest.fn()} />)
    expect(screen.getByLabelText("filters.kindLabel")).toBeInTheDocument()
  })

  /**
   * The `/squads` Runs tab: six runs in the journal, two of them a Squad's.
   * The panel is pinned to `kind: "team"`, so the list renders two — while the
   * chips, counting `allRows`, read "All 6 / Failed 1 / Finished 5" over "No
   * runs match these filters". A chip and the list below it are now one
   * computation, and this walks every chip to prove it.
   */
  it("never shows a chip count the list below it cannot produce", () => {
    const journal = [
      row({ rowId: "j:1", nativeId: "1", runId: "1", label: "Chat one", status: "running" }),
      row({ rowId: "j:2", nativeId: "2", runId: "2", label: "Chat two", status: "error" }),
      row({ rowId: "j:3", nativeId: "3", runId: "3", kind: "goal", label: "G1", status: "done" }),
      row({ rowId: "j:4", nativeId: "4", runId: "4", kind: "goal", label: "G2", status: "done" }),
      row({
        rowId: "j:5",
        nativeId: "5",
        runId: "5",
        kind: "team",
        label: "Squad build",
        status: "running",
        teamId: "team_1",
      }),
      row({
        rowId: "j:6",
        nativeId: "6",
        runId: "6",
        kind: "team",
        label: "Squad ship",
        status: "error",
        teamId: "team_1",
      }),
    ]

    for (const group of ["all", ...COCKPIT_STATUS_GROUPS] as const) {
      const pinned: CockpitFilter = { kind: "team" }
      cockpit = fromJournal(journal, group === "all" ? pinned : { ...pinned, statusGroup: group })
      const view = render(
        <AgentRunsPanel
          onSelect={jest.fn()}
          filterKind="team"
          statusGroup={group}
          onStatusGroup={jest.fn()}
        />
      )

      const chip = screen.getByRole("radio", { name: new RegExp(`^filters\\.${group}`) })
      const shown = Number(/(\d+)$/.exec(chip.textContent ?? "")?.[1] ?? 0)
      const rendered = within(screen.getByRole("list", { name: "title" })).queryAllByRole(
        "button"
      ).length

      expect({ group, shown }).toEqual({ group, shown: rendered })
      view.unmount()
    }
  })

  /** The pinned scope binds the `all` chip too — it is not "everything". */
  it("counts the pinned scope on the all chip, not the whole journal", () => {
    const journal = [
      row({ rowId: "j:1", nativeId: "1", runId: "1", label: "Chat" }),
      row({ rowId: "j:2", nativeId: "2", runId: "2", kind: "goal", label: "Goal" }),
    ]
    cockpit = fromJournal(journal, { kind: "team" })
    render(<AgentRunsPanel onSelect={jest.fn()} filterKind="team" />)

    expect(screen.getByRole("radio", { name: /^filters\.all/ })).toHaveTextContent(
      /^filters\.all0$/
    )
    expect(screen.getByTestId("agent-runs-empty")).toHaveTextContent("empty")
  })

  it("explains an empty journal in the list itself on a narrow screen", () => {
    // No detail pane sits beside the list there to say what fills it.
    compact = true
    cockpit = state({ rows: [], allRows: [] })
    const { rerender } = render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.getByTestId("agent-runs-empty")).toHaveTextContent("detail.emptyPrompt")
    expect(screen.queryByTestId("agent-runs-detail-prompt")).toBeNull()

    cockpit = state({ rows: [], allRows: [row()] })
    rerender(<AgentRunsPanel onSelect={jest.fn()} statusGroup="failed" onStatusGroup={jest.fn()} />)
    expect(screen.getByTestId("agent-runs-empty")).toHaveTextContent("detail.filteredPrompt")
  })

  it("keeps the two-pane split when there is room for it", () => {
    cockpit = state({ selectedRow: row() })
    render(<AgentRunsPanel selectedId="run-1" onSelect={jest.fn()} />)
    expect(screen.getByTestId("detail")).toBeInTheDocument()
    expect(screen.queryByTestId("detail-drawer")).not.toBeInTheDocument()
  })

  it("moves the detail into a drawer on a narrow screen", () => {
    // Side by side, the list held `max-w-sm shrink-0` and took the whole 375px
    // column, leaving the detail pane off the right edge with the document
    // scrolling sideways to reach it.
    compact = true
    cockpit = state({ selectedRow: row() })
    const onSelect = jest.fn()
    render(<AgentRunsPanel selectedId="run-1" onSelect={onSelect} />)

    const drawer = screen.getByTestId("detail-drawer")
    expect(within(drawer).getByTestId("detail")).toHaveTextContent("journal:run-1")
    expect(drawer).toHaveAttribute("data-title", "Chat run")
    // Exactly one copy of the detail, so nothing is rendered off-screen too.
    expect(screen.getAllByTestId("detail")).toHaveLength(1)
  })

  it("honours a container-provided compact answer over the viewport's", () => {
    // The `/bots` Runs card can be ~600px wide on a 1400px monitor: the
    // window says "roomy", the card says otherwise, and the card is right.
    cockpit = state({ selectedRow: row() })
    render(<AgentRunsPanel selectedId="run-1" onSelect={jest.fn()} compact />)
    const drawer = screen.getByTestId("detail-drawer")
    expect(within(drawer).getByTestId("detail")).toBeInTheDocument()
  })

  it("lets a wide container keep the split on a narrow viewport", () => {
    compact = true
    cockpit = state({ selectedRow: row() })
    render(<AgentRunsPanel selectedId="run-1" onSelect={jest.fn()} compact={false} />)
    expect(screen.getByTestId("detail")).toBeInTheDocument()
    expect(screen.queryByTestId("detail-drawer")).not.toBeInTheDocument()
  })

  it("clears the selection when the narrow drawer closes", () => {
    compact = true
    cockpit = state()
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    // Nothing selected: no drawer, and the list still fills the column.
    expect(screen.queryByTestId("detail-drawer")).not.toBeInTheDocument()
  })

  it("hands a drawer close back as a null selection", () => {
    compact = true
    cockpit = state({ selectedRow: row() })
    const onSelect = jest.fn()
    render(<AgentRunsPanel selectedId="run-1" onSelect={onSelect} />)
    fireEvent.click(screen.getByTestId("detail-drawer-close"))
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it("is the list alone on a tablet, where a rail would starve the detail", () => {
    tablet = true
    cockpit = state({ selectedRow: row() })
    render(<AgentRunsPanel selectedId="run-1" onSelect={jest.fn()} />)
    expect(within(screen.getByTestId("detail-drawer")).getByTestId("detail")).toBeInTheDocument()
    expect(screen.queryByTestId("agent-runs-detail")).not.toBeInTheDocument()
  })

  it("puts what the host adds above the list", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} notice={<p>Approve on this phone</p>} />)
    const notice = screen.getByText("Approve on this phone")
    expect(
      notice.compareDocumentPosition(screen.getByTestId("run-list-pane")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
})

/**
 * The navigation's badge on this page counts chat approvals, team gates and
 * waiting fleet agents too, none of which is a run of the list (sidebar audit
 * item 13). They used to be a block of cards above the page's own header.
 */
describe("what waits for a person", () => {
  const asking = row({ rowId: "journal:ask", nativeId: "ask", runId: "ask", label: "Ship it" })
  const runItem = {
    id: "run:ask:i1",
    source: "run",
    kind: "run-approval",
    title: "budget_extension",
    runId: "ask",
    interrupt: {
      id: "i1",
      type: "squad_budget",
      title: "budget_extension",
      reviewKind: "budget_extension",
    },
  } as unknown as AttentionItem
  const chatItem = {
    id: "chat:r1",
    source: "chat",
    kind: "chat-tool-approval",
    title: "Bash",
  } as unknown as AttentionItem

  beforeEach(() => {
    cockpit = state({ rows: [row(), asking], allRows: [row(), asking] })
    attention = [runItem, chatItem]
  })

  it("comes first, each run once, with its question under its name", () => {
    const onSelect = jest.fn()
    render(<AgentRunsPanel onSelect={onSelect} highlightedFleetSessionId="f1" />)
    const group = screen.getByRole("region", { name: "needsYou" })
    expect(within(group).getByRole("heading")).toHaveTextContent("needsYou2")
    const question = within(group).getByRole("button", { name: /Ship it/ })
    expect(question).toHaveTextContent("review.kinds.budget_extension.title")
    fireEvent.click(question)
    expect(onSelect).toHaveBeenCalledWith("ask")
    // What is no run of this list keeps its own row, and is not repeated.
    const others = within(group).getByTestId("attention-rows")
    expect(others).toHaveTextContent(/^Bash$/)
    expect(others).toHaveAttribute("data-highlighted", "f1")
    expect(screen.getAllByText("Ship it")).toHaveLength(1)
    expect(within(screen.getByRole("list", { name: "title" })).getAllByRole("button")).toHaveLength(
      1
    )
  })

  it("keeps a waiting run's row when a filter hides it from the list", () => {
    cockpit = state({ rows: [row()], allRows: [row(), asking] })
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.getByTestId("attention-rows")).toHaveTextContent("budget_extensionBash")
  })

  it("leaves what is not of this Squad or Bot to the page that counts it", () => {
    render(<AgentRunsPanel onSelect={jest.fn()} embedded filterKind="team" teamId="t1" />)
    expect(screen.queryByTestId("attention-rows")).not.toBeInTheDocument()
    expect(screen.getByRole("region", { name: "needsYou" })).toHaveTextContent("Ship it")
  })

  it("does not say the list is empty when every run is waiting", () => {
    cockpit = state({ rows: [asking], allRows: [asking] })
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(screen.queryByTestId("agent-runs-empty")).not.toBeInTheDocument()
    expect(screen.queryByText("otherRuns")).not.toBeInTheDocument()
  })
})

describe("pinning the panel to one source", () => {
  beforeEach(() => {
    cockpit = fromJournal([])
  })

  it("passes a Bot installation through to the cockpit query", () => {
    render(
      <AgentRunsPanel embedded onSelect={jest.fn()} filterKind="bot" botInstallationId="boti_1" />
    )
    expect(lastOptions).toMatchObject({ kind: "bot", botInstallationId: "boti_1" })
  })

  it("omits the key entirely when nothing is pinned, rather than sending undefined", () => {
    // `CockpitFilter` treats a present key as a narrowing, so an explicit
    // undefined and an absent one have to stay distinguishable.
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    expect(lastOptions).not.toHaveProperty("botInstallationId")
    expect(lastOptions).not.toHaveProperty("teamId")
    expect(lastOptions).not.toHaveProperty("origin")
  })
})

describe("the origin filter", () => {
  const remote = row({
    rowId: "journal:api-1",
    nativeId: "api-1",
    runId: "api-1",
    kind: "fusion",
    label: "Summarise the release notes",
    origin: "gateway-api",
    originActorName: "CI robot",
  })

  it("stays out of the header while every run came from this device", () => {
    cockpit = state()
    render(<AgentRunsPanel onSelect={jest.fn()} onOrigin={jest.fn()} />)
    expect(screen.queryByTestId("agent-runs-origin-filter")).not.toBeInTheDocument()
  })

  it("appears once a run arrived from somewhere else, and pins the query", () => {
    cockpit = state({ rows: [remote], allRows: [remote] })
    const onOrigin = jest.fn()
    const { rerender } = render(<AgentRunsPanel onSelect={jest.fn()} onOrigin={onOrigin} />)
    expect(screen.getByTestId("agent-runs-origin-filter")).toBeInTheDocument()
    rerender(<AgentRunsPanel onSelect={jest.fn()} origin="gateway-api" onOrigin={onOrigin} />)
    expect(lastOptions).toMatchObject({ origin: "gateway-api" })
  })

  it("stays visible while it is pinned, even if the filtered list is empty", () => {
    // Otherwise selecting "Gateway API" on a list with no matches would remove
    // the control that is the only way back.
    cockpit = state({ rows: [], allRows: [] })
    render(<AgentRunsPanel onSelect={jest.fn()} origin="gateway-api" onOrigin={jest.fn()} />)
    expect(screen.getByTestId("agent-runs-origin-filter")).toBeInTheDocument()
  })

  it("names the key that asked, on the row itself", () => {
    cockpit = state({ rows: [remote], allRows: [remote] })
    render(<AgentRunsPanel onSelect={jest.fn()} />)
    const list = screen.getByRole("list", { name: "title" })
    expect(list).toHaveTextContent(/originActor/)
  })
})

it("renders past run starts as elapsed time instead of overdue deadlines", () => {
  cockpit.rows = [row({ startedAt: Date.now() - 300_000 })]
  render(<AgentRunsPanel onSelect={jest.fn()} />)
  expect(screen.getByRole("button", { name: /5 minutes ago/ })).toBeInTheDocument()
  expect(screen.queryByText("Overdue")).not.toBeInTheDocument()
})

it("keeps the shared status filters inside a narrow embedded Bot panel", () => {
  const onStatusGroup = jest.fn()
  render(
    <AgentRunsPanel
      embedded
      compact
      filterKind="bot"
      onStatusGroup={onStatusGroup}
      onSelect={jest.fn()}
    />
  )
  const controls = screen.getByTestId("agent-runs-embedded-controls")
  expect(screen.queryByTestId("agent-runs-header")).not.toBeInTheDocument()
  fireEvent.click(within(controls).getByRole("radio", { name: /filters.failed/ }))
  expect(onStatusGroup).toHaveBeenCalledWith("failed")
})
