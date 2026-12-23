/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"
import { DEFAULT_WORKFLOW_FILTERS, useWorkflowLibraryStore } from "@/stores/workflow"


import { WorkflowList } from "./workflow-list"

jest.mock("next/link", () => {
  const Link = ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
  return { __esModule: true, default: Link }
})

// Ordered queue: each useLiveQuery call shifts the next value. Render order is
// childFolders → folderPath → folderWorkflows → recentlyFailed → runCounts →
// activeRuns → pendingTriggers.
const liveQueries: Array<unknown> = []
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (factory: () => unknown) => {
    void factory
    return liveQueries.shift()
  },
}))

jest.mock("@/lib/db/workflows", () => ({
  listWorkflowsInFolder: jest.fn(),
  getRecentlyFailedWorkflowIds: jest.fn(),
  getRunCounts: jest.fn(),
}))
jest.mock("@/lib/db/workflow-folders", () => ({
  listChildFolders: jest.fn(),
  getFolderPath: jest.fn(),
}))

jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    workflowRuns: {
      where: () => ({ equals: () => ({ toArray: () => Promise.resolve([]) }) }),
    },
    mobileOutboundQueue: {
      where: () => ({ equals: () => ({ toArray: () => Promise.resolve([]) }) }),
    },
  }),
}))

jest.mock("@/lib/sync/companion-sync", () => ({ runSyncDown: jest.fn(async () => {}) }))
const runFromLibrary = jest.fn(async (_workflow: unknown) => null)
jest.mock("./use-library-run", () => ({
  useLibraryRun: () => runFromLibrary,
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), message: jest.fn(), error: jest.fn() },
}))
// The swipe gesture itself is SwipeRow's own business (and tested there);
// here only what its actions do matters, so expose them as plain buttons.
jest.mock("@/components/interactions/swipe-row", () => ({
  SwipeRow: ({
    children,
    rightActions,
  }: {
    children: React.ReactNode
    rightActions: Array<{ id: string; label: string; onSelect: () => void }>
  }) => (
    <div>
      {children}
      {rightActions.map((action) => (
        <button
          key={action.id}
          type="button"
          data-testid={`swipe-action-${action.id}`}
          onClick={action.onSelect}
        >
          {action.label}
        </button>
      ))}
    </div>
  ),
}))

// Heavy library children — stub to keep this focused on the list shell.
jest.mock("./workflow-list-toolbar", () => ({
  WorkflowListToolbar: ({ onNewWorkflow }: { onNewWorkflow: () => void }) => (
    <button type="button" data-testid="toolbar-new" onClick={onNewWorkflow}>
      new
    </button>
  ),
}))
jest.mock("@/components/workflow/library/workflow-create-dialog", () => ({
  WorkflowCreateDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="create-dialog-open" /> : null,
}))
jest.mock("@/components/workflow/library/workflow-create-folder-dialog", () => ({
  WorkflowCreateFolderDialog: () => <div data-testid="create-folder-dialog" />,
}))
jest.mock("@/components/workflow/library/workflow-folder-breadcrumb", () => ({
  WorkflowFolderBreadcrumb: ({ path }: { path: unknown[] }) => (
    <div data-testid="breadcrumb-stub">{path.length}</div>
  ),
}))

const saveMock: jest.Mock<Promise<void>, [Record<string, unknown>]> = jest.fn()
const settingsRef: { value: { pinnedWorkflowIds?: string[] } | null } = {
  value: { pinnedWorkflowIds: [] },
}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (
    selector: (s: {
      settings: { pinnedWorkflowIds?: string[] } | null
      save: typeof saveMock
    }) => unknown
  ) => selector({ settings: settingsRef.value, save: saveMock }),
}))

jest.mock("./trigger-button", () => ({
  TriggerButton: ({ workflow }: { workflow: { id: string } }) => (
    <button type="button" data-testid={`trigger-${workflow.id}`}>
      Run
    </button>
  ),
}))
jest.mock("./pinned-section", () => ({
  PinnedSection: ({ pinnedIds }: { pinnedIds: string[] }) =>
    pinnedIds.length > 0 ? <div data-testid="pinned-section-stub">{pinnedIds.length}</div> : null,
}))
jest.mock("./recent-runs-feed", () => ({
  RecentRunsFeed: () => <div data-testid="recent-runs-stub" />,
}))
jest.mock("./pending-human-input-card", () => ({
  PendingHumanInputCard: ({ linkedId }: { linkedId?: string }) => (
    <div data-testid="pending-human-input-stub">{linkedId}</div>
  ),
}))
jest.mock("./pending-approvals-card", () => ({
  PendingApprovalsCard: ({ linkedId }: { linkedId?: string }) => (
    <div data-testid="pending-approvals-stub">{linkedId}</div>
  ),
}))
jest.mock("@/components/interactions/long-press", () => ({
  LongPress: ({ children, onLongPress }: { children: React.ReactNode; onLongPress: () => void }) => (
    <span data-testid="long-press-stub" onContextMenu={() => onLongPress()}>
      {children}
    </span>
  ),
}))
jest.mock("@/components/mobile/empty-state", () => ({
  EmptyState: ({
    title,
    description,
    spotIcon,
    cta,
  }: {
    title: string
    description?: string
    spotIcon?: string
    cta?: { label: string; onSelect: () => void; testId?: string }
  }) => (
    <div data-testid="empty-state" data-spot-icon={spotIcon}>
      <span>{title}</span>
      {description ? <span data-testid="empty-state-description">{description}</span> : null}
      {cta ? (
        <button type="button" data-testid={cta.testId} onClick={cta.onSelect}>
          {cta.label}
        </button>
      ) : null}
    </div>
  ),
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const wf = (id: string, name = id, description?: string): WorkflowRow =>
  ({
    id,
    name,
    description,
    schemaVersion: 2,
    nodes: [],
    edges: [],
    settings: {},
    createdAt: 0,
    updatedAt: 0,
  }) as unknown as WorkflowRow

function pushQueries({
  folders = [] as unknown,
  path = [] as unknown,
  workflows = [] as unknown,
  runs = [] as unknown,
  triggers = [] as unknown,
} = {}) {
  liveQueries.push(
    folders,
    path,
    workflows,
    new Set<string>(),
    new Map<string, number>(),
    runs,
    triggers
  )
}

beforeEach(() => {
  liveQueries.length = 0
  saveMock.mockReset().mockResolvedValue(undefined)
  settingsRef.value = { pinnedWorkflowIds: [] }
  useWorkflowLibraryStore.setState({
    currentFolderId: ROOT_FOLDER_ID,
    query: "",
    sort: "updated",
    filters: DEFAULT_WORKFLOW_FILTERS,
  })
})

describe("<WorkflowList />", () => {
  it("renders the empty state when nothing exists", () => {
    pushQueries({})
    render(<WorkflowList />)
    expect(screen.getByTestId("empty-state")).toBeInTheDocument()
    expect(screen.getByTestId("empty-state")).toHaveAttribute("data-spot-icon", "workflows")
    expect(screen.queryByTestId("pinned-section-stub")).not.toBeInTheDocument()
  })

  /**
   * Under the read-only boundary the page sat in a flex row and shrank to its
   * content; `.safe-area-pt` overrode `pt-3` on the same element, so the title
   * touched the banner; and the last section ended flush on the tab bar.
   */
  it("fills the width, pads the title itself and clears the tab bar", () => {
    pushQueries({})
    render(<WorkflowList />)
    const main = screen.getByTestId("mobile-workflow-list")
    expect(main).toHaveClass("w-full", "min-w-0", "pb-6", "safe-area-pt")
    expect(main).not.toHaveClass("pt-3")
    expect(screen.getByRole("heading", { level: 1 }).closest("header")).toHaveClass("pt-3")
  })

  it("renders rows + pinned + recent feed at the root", () => {
    pushQueries({ workflows: [wf("a", "Alpha", "Daily snap"), wf("b", "Beta")] })
    settingsRef.value = { pinnedWorkflowIds: ["a"] }
    render(<WorkflowList />)
    expect(screen.getByTestId("pinned-section-stub")).toHaveTextContent("1")
    expect(screen.getByTestId("workflow-row-a")).toBeInTheDocument()
    expect(screen.getByTestId("workflow-row-b")).toBeInTheDocument()
    expect(screen.getByTestId("workflow-pinned-a")).toBeInTheDocument()
    expect(screen.queryByTestId("workflow-pinned-b")).not.toBeInTheDocument()
    expect(screen.getByTestId("recent-runs-stub")).toBeInTheDocument()
    expect(screen.getByTestId("pending-human-input-stub")).toBeInTheDocument()
    expect(screen.getByTestId("pending-approvals-stub")).toBeInTheDocument()
  })

  it("joins the rows into one surface instead of a frame per workflow", () => {
    // Three workflows used to be three bordered boxes floating on the page,
    // with an eight-pixel gap between each. A phone list is one object with
    // hairline rows, which is the shape /me settled on.
    pushQueries({ workflows: [wf("a", "Alpha", "Daily snap"), wf("b", "Beta")] })
    const { container } = render(<WorkflowList />)
    expect(container.querySelector('[data-slot="card"]')).toBeNull()
    const list = screen.getByTestId("workflow-row-a").closest("ul")
    expect(list?.className).toMatch(/border/)
    expect(list?.className).not.toMatch(/gap-2/)
    // Every row but the last carries the separator.
    expect(screen.getByTestId("workflow-row-a").closest("li")?.className).toMatch(
      /not-last:border-b/
    )
  })

  it("shows the Active badge for a running workflow", () => {
    pushQueries({ workflows: [wf("a", "Alpha")], runs: [{ workflowId: "a" }] })
    render(<WorkflowList />)
    expect(screen.getByTestId("workflow-active-a")).toBeInTheDocument()
  })

  it("shows the Sending badge for a workflow whose trigger is on the wire", () => {
    pushQueries({
      workflows: [wf("a", "Alpha")],
      triggers: [{ status: "sending", payload: { workflowId: "a" } }],
    })
    render(<WorkflowList />)
    const badge = screen.getByTestId("workflow-sending-a")
    expect(badge).toHaveAttribute("data-state", "sending")
    expect(badge).toHaveTextContent("sending")
  })

  /**
   * A run waiting for a desktop that is switched off is queued, not being
   * sent — the word the banner ("1 queued") and the queue sheet use.
   */
  it("shows the Queued badge for a workflow whose trigger is waiting for the Host", () => {
    pushQueries({
      workflows: [wf("a", "Alpha")],
      triggers: [{ status: "pending", payload: { workflowId: "a" } }],
    })
    render(<WorkflowList />)
    const badge = screen.getByTestId("workflow-sending-a")
    expect(badge).toHaveAttribute("data-state", "queued")
    expect(badge).toHaveTextContent("queuedBadge")
  })

  // The swipe is the row's Run, not a second copy of it: what it queues (and
  // that an unpublished workflow is not queued) is `useLibraryRun`'s.
  it("runs the swiped workflow through the library Run", async () => {
    runFromLibrary.mockClear()
    pushQueries({ workflows: [wf("a", "Alpha")] })
    render(<WorkflowList />)
    fireEvent.click(screen.getByTestId("swipe-action-run"))
    await waitFor(() =>
      expect(runFromLibrary).toHaveBeenCalledWith(expect.objectContaining({ id: "a", name: "Alpha" }))
    )
  })

  it("prefers the Active badge over Sending when a run is already live", () => {
    pushQueries({
      workflows: [wf("a", "Alpha")],
      runs: [{ workflowId: "a" }],
      triggers: [{ status: "pending", payload: { workflowId: "a" } }],
    })
    render(<WorkflowList />)
    expect(screen.getByTestId("workflow-active-a")).toBeInTheDocument()
    expect(screen.queryByTestId("workflow-sending-a")).not.toBeInTheDocument()
  })

  it("renders child folders and enters one on tap", () => {
    pushQueries({ folders: [{ id: "f1", name: "Reports" }], workflows: [] })
    render(<WorkflowList />)
    expect(screen.getByTestId("mobile-workflow-folder-f1")).toHaveTextContent("Reports")
    fireEvent.click(screen.getByTestId("mobile-workflow-folder-f1"))
    expect(useWorkflowLibraryStore.getState().currentFolderId).toBe("f1")
  })

  it("shows the breadcrumb and hides pinned/recent inside a sub-folder", () => {
    useWorkflowLibraryStore.setState({ currentFolderId: "f1" })
    settingsRef.value = { pinnedWorkflowIds: ["a"] }
    pushQueries({ path: [{ id: "f1", name: "Reports" }], workflows: [wf("a", "Alpha")] })
    render(<WorkflowList />)
    expect(screen.getByTestId("breadcrumb-stub")).toHaveTextContent("1")
    expect(screen.queryByTestId("pinned-section-stub")).not.toBeInTheDocument()
    expect(screen.queryByTestId("recent-runs-stub")).not.toBeInTheDocument()
    expect(screen.queryByTestId("pending-human-input-stub")).not.toBeInTheDocument()
    expect(screen.queryByTestId("pending-approvals-stub")).not.toBeInTheDocument()
  })

  it("shows the request a tapped notification named whatever folder was left open", () => {
    useWorkflowLibraryStore.setState({ currentFolderId: "f1" })
    const folder = { path: [{ id: "f1", name: "Reports" }], workflows: [wf("a", "Alpha")] }
    pushQueries(folder)
    const view = render(<WorkflowList linkedApprovalId="apr-1" />)
    expect(screen.getByTestId("pending-approvals-stub")).toHaveTextContent("apr-1")
    expect(screen.queryByTestId("pending-human-input-stub")).not.toBeInTheDocument()
    view.unmount()
    pushQueries(folder)
    render(<WorkflowList linkedFormId="hir-1" />)
    expect(screen.getByTestId("pending-human-input-stub")).toHaveTextContent("hir-1")
    expect(screen.queryByTestId("pending-approvals-stub")).not.toBeInTheDocument()
  })

  // The old copy sent the reader to the desktop while "+" opened the same
  // dialog right here; the empty state now offers it in place.
  it("offers the create dialog from the empty state", () => {
    pushQueries({})
    render(<WorkflowList />)
    fireEvent.click(screen.getByTestId("mobile-workflow-empty-create"))
    expect(screen.getByTestId("create-dialog-open")).toBeInTheDocument()
  })

  it("opens the create dialog from the toolbar", () => {
    pushQueries({})
    render(<WorkflowList />)
    expect(screen.queryByTestId("create-dialog-open")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("toolbar-new"))
    expect(screen.getByTestId("create-dialog-open")).toBeInTheDocument()
  })

  it("long-press opens the action sheet whose pin delegates to save", async () => {
    pushQueries({ workflows: [wf("a", "Alpha")] })
    render(<WorkflowList />)
    fireEvent.contextMenu(screen.getAllByTestId("long-press-stub")[0])
    await waitFor(() =>
      expect(screen.getByTestId("workflow-row-actions-sheet")).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId("workflow-action-pin"))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    expect(saveMock.mock.calls[0][0]).toEqual({ pinnedWorkflowIds: ["a"] })
  })

  it("shows search-empty copy with a clear action instead of 'no workflows yet' when a query matches nothing", () => {
    useWorkflowLibraryStore.setState({ query: "nonexistent" })
    pushQueries({ workflows: [wf("a", "Alpha")] })
    render(<WorkflowList />)
    expect(screen.getByTestId("empty-state")).toHaveTextContent("searchTitle")
    expect(screen.getByTestId("empty-state-description")).toHaveTextContent("searchDescription")
    expect(screen.queryByTestId("mobile-workflow-empty-create")).not.toBeInTheDocument()

    const clearBtn = screen.getByTestId("mobile-workflow-empty-clear")
    expect(clearBtn).toHaveTextContent("clearSearch")
    fireEvent.click(clearBtn)
    expect(useWorkflowLibraryStore.getState().query).toBe("")
    expect(useWorkflowLibraryStore.getState().filters).toEqual(DEFAULT_WORKFLOW_FILTERS)
  })

  it("shows filter-empty copy and clears both query and facet filters", () => {
    useWorkflowLibraryStore.setState({
      query: "",
      filters: { ...DEFAULT_WORKFLOW_FILTERS, hasTrigger: true },
    })
    pushQueries({ workflows: [wf("a", "Alpha")] })
    render(<WorkflowList />)
    expect(screen.getByTestId("empty-state")).toHaveTextContent("filterTitle")
    expect(screen.getByTestId("empty-state-description")).toHaveTextContent("filterDescription")

    const clearBtn = screen.getByTestId("mobile-workflow-empty-clear")
    expect(clearBtn).toHaveTextContent("clearFilters")
    fireEvent.click(clearBtn)
    expect(useWorkflowLibraryStore.getState().filters).toEqual(DEFAULT_WORKFLOW_FILTERS)
  })

  it("shows folder-empty copy inside an empty sub-folder", () => {
    useWorkflowLibraryStore.setState({ currentFolderId: "f1" })
    pushQueries({ path: [{ id: "f1", name: "Reports" }], workflows: [] })
    render(<WorkflowList />)
    expect(screen.getByTestId("empty-state")).toHaveTextContent("folderTitle")
    expect(screen.getByTestId("empty-state-description")).toHaveTextContent("folderDescription")
    expect(screen.getByTestId("mobile-workflow-empty-create")).toBeInTheDocument()
  })
})
