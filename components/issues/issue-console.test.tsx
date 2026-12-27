/**
 * @jest-environment jsdom
 *
 * Orchestration-level tests: the rail, the filter bar, the board, the list and
 * the inspector each have their own suite, so they are stubbed here and this
 * file asserts on what the console hands them and what it does with what comes
 * back.
 */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))
const mockSyncAvailability = jest.fn(
  (): { canSync: boolean; reason?: "sync.sourceDisconnected" } => ({ canSync: true })
)
jest.mock("./kept-copy-source-state", () => ({
  useIssueSyncAvailability: () => mockSyncAvailability(),
}))

let shellProps: Record<string, unknown> = {}
jest.mock("@/components/feature-shell/feature-page-shell", () => ({
  FeaturePageShell: (props: Record<string, unknown>) => {
    shellProps = props
    const { header, children, leftPane, rightPane } = props as {
      header: React.ReactNode
      children: React.ReactNode
      leftPane?: { content: React.ReactNode }
      rightPane?: { content: React.ReactNode }
    }
    return (
      <div>
        {header}
        {leftPane?.content}
        {children}
        {rightPane?.content}
      </div>
    )
  },
}))

// The rail is a column only at the desktop tier; below it the shell draws it as
// a drawer, which these tests check by switching the tier.
let breakpoint: "mobile" | "tablet" | "desktop" = "desktop"
jest.mock("@/hooks/ui", () => ({
  ...jest.requireActual("@/hooks/ui"),
  useBreakpoint: () => breakpoint,
}))

let headerProps: Record<string, unknown> = {}
jest.mock("@/components/feature-shell/feature-page-header", () => ({
  FeaturePageHeader: (props: Record<string, unknown>) => {
    headerProps = props
    const { actions, controls, context, breadcrumb } = props as Record<string, React.ReactNode>
    const status = props.status as { label: string; tone?: string; testId?: string } | undefined
    return (
      <div data-testid="header-stub">
        {breadcrumb}
        {status ? (
          <span data-testid={status.testId} data-tone={status.tone} data-slot="status">
            {status.label}
          </span>
        ) : null}
        {context}
        {actions}
        {controls}
      </div>
    )
  },
}))

let boardProps: Record<string, unknown> = {}
jest.mock("./board/issue-board", () => ({
  IssueBoard: (props: Record<string, unknown>) => {
    boardProps = props
    return <div data-testid="board-stub" />
  },
}))
let listProps: Record<string, unknown> = {}
jest.mock("./list/issue-list", () => ({
  IssueList: (props: Record<string, unknown>) => {
    listProps = props
    return <div data-testid="list-stub" />
  },
}))
let railProps: Record<string, unknown> = {}
jest.mock("./rail/manage-labels-dialog", () => ({
  ManageLabelsDialog: (props: Record<string, unknown>) =>
    props.open ? <div data-testid="manage-labels-stub" /> : null,
}))
jest.mock("./rail/issue-rail", () => ({
  IssueRail: (props: Record<string, unknown>) => {
    railProps = props
    return <div data-testid="rail-stub" />
  },
}))
let filterBarProps: Record<string, unknown> = {}
jest.mock("./filter-bar/issue-filter-bar", () => ({
  IssueFilterBar: (props: Record<string, unknown>) => {
    filterBarProps = props
    return <div data-testid="filter-bar-stub" />
  },
}))
let bulkProps: Record<string, unknown> = {}
jest.mock("./list/issue-bulk-toolbar", () => ({
  IssueBulkToolbar: (props: Record<string, unknown>) => {
    bulkProps = props
    const items = props.items as unknown[]
    return items.length > 0 ? <div data-testid="bulk-stub">{items.length}</div> : null
  },
}))
jest.mock("./issue-context-menu", () => ({
  IssueContextMenu: (props: Record<string, unknown>) => {
    const { item, children } = props as { item: { unifiedId: string }; children: React.ReactNode }
    return <div data-testid={`context-${item.unifiedId}`}>{children}</div>
  },
}))
let deleteDialogProps: Record<string, unknown> = {}
jest.mock("./delete-issue-dialog", () => ({
  DeleteIssueDialog: (props: Record<string, unknown>) => {
    deleteDialogProps = props
    return props.open ? <div data-testid="delete-dialog-stub" /> : null
  },
}))
let heldDialogProps: Record<string, unknown> = {}
jest.mock("./complete-held-issue-dialog", () => ({
  CompleteHeldIssueDialog: (props: Record<string, unknown>) => {
    heldDialogProps = props
    return props.open ? <div data-testid="complete-held-stub" /> : null
  },
}))
let detailProps: Record<string, unknown> = {}
jest.mock("./issue-detail-panel", () => ({
  IssueDetailPanel: (props: Record<string, unknown>) => {
    detailProps = props
    return <div data-testid="detail-stub" />
  },
}))
let createProps: Record<string, unknown> = {}
jest.mock("./create-issue-page", () => ({
  CreateIssuePage: (props: Record<string, unknown>) => {
    createProps = props
    return props.open ? <div data-testid="create-dialog-stub" /> : null
  },
}))
const mockFollowQueuedCreate = jest.fn(
  (_id: string, _onSettled: (outcome: unknown) => void) => () => {}
)
jest.mock("@/lib/issues/shared-create", () => ({
  followQueuedCreate: (id: string, onSettled: (outcome: unknown) => void) =>
    mockFollowQueuedCreate(id, onSettled),
}))
let collabStaleForTest = false
jest.mock("./collab-refresh-stale-badge", () => ({
  useCollabRefreshStale: () => collabStaleForTest,
}))
jest.mock("@/hooks/issues/use-assignee-options", () => ({
  useAssigneeOptions: () => [],
}))

const mockApplyBulk = jest.fn().mockResolvedValue({ applied: 1, queued: 0, skipped: 0, failed: 0 })
const mockCanApplyBulk = jest.fn((..._a: unknown[]): unknown => ({ ok: true }))
jest.mock("@/lib/issues/bulk-actions", () => ({
  applyIssueBulkAction: (...a: unknown[]) => mockApplyBulk(...a),
  canApplyBulkAction: (...a: unknown[]) => mockCanApplyBulk(...a),
}))

const mockReloadMembers = jest.fn()
let mockMemberOptions: unknown[] = []
const mockMembersFor = jest.fn((_workspaceId: string | null | undefined) => ({
  options: mockMemberOptions,
  reload: mockReloadMembers,
}))
jest.mock("@/hooks/issues/use-collab-assignee-members", () => ({
  useCollabAssigneeMembers: (workspaceId: string | null | undefined) => mockMembersFor(workspaceId),
}))

let mockCollabSelf: { userId: string; label?: string } | null | undefined = undefined
jest.mock("@/hooks/issues/use-collab-self", () => ({
  ...jest.requireActual("@/hooks/issues/use-collab-self"),
  useCollabSelf: () => mockCollabSelf,
}))

const mockMoveIssue = jest.fn().mockResolvedValue(null)
const mockReorderIssues = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/issues", () => ({
  listIssues: jest.fn(),
}))
jest.mock("@/lib/issues/service", () => ({
  moveIssueRecord: (...a: unknown[]) => mockMoveIssue(...a),
  reorderIssueRecords: (...a: unknown[]) => mockReorderIssues(...a),
  resolveCollabConflict: jest.fn(),
}))
jest.mock("@/lib/db/issue-projects", () => ({ listIssueProjects: jest.fn() }))
jest.mock("@/lib/db/labels", () => ({ listLabels: jest.fn() }))

// Stable references on purpose: a fresh array per render would mask whether
// the console's fan-out effect is identity-fragile.
const EMPTY_ROWS: unknown[] = []
let projectsForTest: unknown[] = EMPTY_ROWS
let labelsForTest: unknown[] = EMPTY_ROWS
let runningIdsForTest: ReadonlySet<string> = new Set()
let squadRunsForTest: ReadonlyMap<string, unknown> = new Map()
jest.mock("@/hooks/data", () => ({
  useClientLiveQuery: (query: unknown, _deps: unknown, initial: unknown) => {
    if (initial instanceof Set) return runningIdsForTest
    if (initial instanceof Map) return squadRunsForTest
    const source = String(query)
    if (source.includes("listIssueProjects")) return projectsForTest
    if (source.includes("listLabels")) return labelsForTest
    return EMPTY_ROWS
  },
}))

let viewerForTest = { selfKey: "human:self", agentKeys: [] as string[] }
jest.mock("@/lib/issues/run/running", () => ({
  SELF_ACTOR_KEY: "human:self",
  listRunningIssueIds: () => Promise.resolve(new Set()),
  listSquadRunsByIssue: () => Promise.resolve(new Map()),
  loadIssueViewerContext: () => Promise.resolve(viewerForTest),
}))

/**
 * The board's live read. Each subscription asks `mockListAll` for its first
 * snapshot (so a test sets the rows with `mockResolvedValue`), and
 * `pushSnapshot` delivers a later one to every live subscriber, as a source
 * change does.
 */
const mockListAll = jest.fn()
const mockLiveBoards = new Set<(snapshot: unknown) => void>()
function pushSnapshot(snapshot: { items: unknown[]; errors: unknown[] }) {
  act(() => {
    for (const deliver of mockLiveBoards) deliver(snapshot)
  })
}
jest.mock("@/lib/issues/sources/registry", () => {
  const registry = {
    subscribeAll: (query: unknown, onChange: (snapshot: unknown) => void) => {
      let live = true
      const deliver = (snapshot: unknown) => {
        if (live) onChange({ loading: [], ...(snapshot as object) })
      }
      mockLiveBoards.add(deliver)
      void Promise.resolve(mockListAll(query)).then((snapshot) => {
        if (snapshot) deliver(snapshot)
      })
      return () => {
        live = false
        mockLiveBoards.delete(deliver)
      }
    },
  }
  return { getIssueSourceRegistry: () => registry }
})

const mockRefreshAfterWrite = jest.fn(async (..._a: unknown[]) => {})
jest.mock("@/lib/issues/github-event-refresh", () => ({
  getGithubEventIssueRefresher: () => ({
    refreshAfterWrite: (...a: unknown[]) => mockRefreshAfterWrite(...a),
  }),
}))
const mockRunIssueSync = jest.fn(async (..._a: unknown[]) => ({
  bindingCount: 0,
  mirror: { repoCount: 0, results: [], failures: [] },
  outcomes: [],
  failures: [],
  unowned: [],
}))
jest.mock("@/lib/issues/sync/runner", () => ({
  runWorkspaceIssueSync: (...a: unknown[]) => mockRunIssueSync(...a),
}))
jest.mock("./sync-conflicts-panel", () => ({
  SyncConflictsPanel: () => <div data-testid="sync-conflicts-panel-stub" />,
}))
jest.mock("./import/import-issues-dialog", () => ({
  ImportIssuesDialog: (props: { open: boolean }) =>
    props.open ? <div data-testid="import-issues-dialog-stub" /> : null,
}))

const toastCalls: Array<[string, unknown]> = []
jest.mock("sonner", () => ({
  toast: {
    error: (m: unknown) => toastCalls.push(["error", m]),
    success: (m: unknown) => toastCalls.push(["success", m]),
    warning: (m: unknown) => toastCalls.push(["warning", m]),
    info: (m: unknown) => toastCalls.push(["info", m]),
  },
}))

let activeProjectId: string | null = "w1"
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (selector: (s: { activeProjectId: string | null }) => unknown) =>
    selector({ activeProjectId }),
}))

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import { FULL_ISSUE_CAPABILITIES, READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import { EMPTY_ISSUE_FILTER } from "@/lib/issues/board-model"
import { useIssueViewStore } from "@/stores/issues/issue-view-store"
import { IssueConsole } from "./issue-console"
import { registerIssueSyncProvider, resetIssueSyncRegistry } from "@/lib/issues/sync/registry"

it("reacts to plugin provider availability without requiring project rows to change", async () => {
  const id = "plugin:console/tracker"
  projectsForTest = [
    {
      id: "p1",
      projectId: "w1",
      name: "Plugins",
      resources: [
        { kind: "plugin", providerId: id, schemaVersion: 1, config: { project: "remote" } },
      ],
    },
  ]
  render(<IssueConsole />)
  await screen.findByTestId("board-stub")
  const action = () =>
    (headerProps.secondaryActions as Array<{ id: string; disabled: boolean }>).find(
      (entry) => entry.id === "sync"
    )!
  expect(action().disabled).toBe(true)
  let dispose!: () => void
  act(() => {
    dispose = registerIssueSyncProvider({
      id,
      label: "Tracker",
      pullFields: [],
      pushFields: [],
      resolveBindings: () => [],
      pull: async () => ({ items: [], notModified: true }),
      resource: {
        label: "Tracker",
        schemaVersion: 1,
        schema: { type: "object", properties: {} },
        describe: () => ({ key: "remote", label: "Remote" }),
      },
    })
  })
  expect(action().disabled).toBe(false)
  act(() => dispose())
  expect(action().disabled).toBe(true)
  resetIssueSyncRegistry()
})

function item(over: Partial<UnifiedIssueItem> = {}): UnifiedIssueItem {
  const kind = over.kind ?? "local"
  const sourceId = over.sourceId ?? "i1"
  return {
    unifiedId: `${kind}:${sourceId}`,
    kind,
    sourceId,
    identifier: "MERC-1",
    title: "Ship it",
    status: "todo",
    statusCategory: statusCategoryOf("todo"),
    priority: "none",
    labelIds: [],
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    origin: { deepLinkHref: "/issues" },
    capabilities: kind === "local" ? FULL_ISSUE_CAPABILITIES : READ_ONLY_ISSUE_CAPABILITIES,
    ...over,
  }
}

/** Call a captured prop callback inside `act`. */
function callProp<T extends unknown[]>(
  props: Record<string, unknown>,
  name: string,
  ...args: T
): void {
  act(() => {
    ;(props[name] as (...a: T) => void)(...args)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockCollabSelf = undefined
  mockMemberOptions = []
  mockSyncAvailability.mockReturnValue({ canSync: true })
  window.localStorage.clear()
  useIssueViewStore.getState().reset()
  breakpoint = "desktop"
  shellProps = {}
  headerProps = {}
  boardProps = {}
  listProps = {}
  railProps = {}
  filterBarProps = {}
  bulkProps = {}
  deleteDialogProps = {}
  heldDialogProps = {}
  detailProps = {}
  toastCalls.length = 0
  activeProjectId = "w1"
  projectsForTest = EMPTY_ROWS
  labelsForTest = EMPTY_ROWS
  runningIdsForTest = new Set()
  collabStaleForTest = false
  squadRunsForTest = new Map()
  viewerForTest = { selfKey: "human:self", agentKeys: [] }
  mockListAll.mockResolvedValue({ items: [], errors: [] })
})

it("disables manual sync with the disconnected source reason", async () => {
  mockSyncAvailability.mockReturnValue({ canSync: false, reason: "sync.sourceDisconnected" })
  render(<IssueConsole />)
  await screen.findByTestId("board-stub")
  const sync = (
    headerProps.secondaryActions as Array<{
      id: string
      label: string
      disabled: boolean
      onSelect(): void
    }>
  ).find((action) => action.id === "sync")!
  expect(sync).toMatchObject({ disabled: true, label: "sync.sourceDisconnected" })
  await act(async () => sync.onSelect())
  expect(mockRunIssueSync).not.toHaveBeenCalled()
})

describe("IssueConsole", () => {
  describe("data", () => {
    it("reads the board through the source registry, not straight from Dexie", async () => {
      render(<IssueConsole />)
      await waitFor(() => expect(mockListAll).toHaveBeenCalledWith({ projectId: "w1" }))
    })

    it("follows a federated change with no local write and no re-read", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      await waitFor(() => expect((boardProps.items as unknown[]).length).toBe(1))
      pushSnapshot({
        items: [item(), item({ unifiedId: "agent-team:t1", kind: "agent-team", sourceId: "t1" })],
        errors: [],
      })
      expect((boardProps.items as Array<{ unifiedId: string }>).map((i) => i.unifiedId)).toContain(
        "agent-team:t1"
      )
      expect(mockListAll).toHaveBeenCalledTimes(1)
    })

    it("stops following the sources on unmount", async () => {
      const { unmount } = render(<IssueConsole />)
      await waitFor(() => expect(mockLiveBoards.size).toBe(1))
      unmount()
      expect(mockLiveBoards.size).toBe(0)
    })

    it("does not query when no workspace is active", async () => {
      activeProjectId = null
      render(<IssueConsole />)
      await waitFor(() => expect(mockListAll).not.toHaveBeenCalled())
    })
  })

  describe("layout", () => {
    it("mounts the rail in the shell's left pane", async () => {
      render(<IssueConsole />)
      expect(await screen.findByTestId("rail-stub")).toBeInTheDocument()
      expect(shellProps.leftPane).toBeDefined()
    })

    it("hides the rail when it is collapsed, and says so on the toggle", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("rail-stub")
      fireEvent.click(screen.getByTestId("issue-rail-toggle"))
      await waitFor(() => expect(screen.queryByTestId("rail-stub")).not.toBeInTheDocument())
      expect(shellProps.leftPane).toBeUndefined()
    })

    it("leads the header with the rail toggle, not the action strip", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("rail-stub")
      expect(headerProps.actions).toBeUndefined()
      expect(headerProps.breadcrumb).toBeDefined()
    })

    it("below the desktop tier, leaves the rail to the shell's drawer, even when collapsed", async () => {
      breakpoint = "tablet"
      useIssueViewStore.getState().setRailCollapsed(true)
      render(<IssueConsole />)
      // No second control for the pane the shell's drawer trigger already opens.
      expect(screen.queryByTestId("issue-rail-toggle")).toBeNull()
      // A rail collapsed at full width must not take the drawer away too.
      expect(await screen.findByTestId("rail-stub")).toBeInTheDocument()
      expect(shellProps.leftPane).toBeDefined()
    })

    it("renders the filter bar above the layout rather than in the header", async () => {
      render(<IssueConsole />)
      expect(await screen.findByTestId("filter-bar-stub")).toBeInTheDocument()
      expect(headerProps.controls).toBeUndefined()
    })

    it("offers create as the header's primary action", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(headerProps.primaryAction).toMatchObject({
        id: "create",
        disabled: false,
        icon: expect.anything(),
      })
    })

    it("draws the tracker's route tabs with issues current, and a description", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(headerProps.tabs).toMatchObject({ value: "issues", ariaLabel: "rail.trackerNav" })
      expect((headerProps.tabs as { onValueChange?: unknown }).onValueChange).toBeUndefined()
      expect(headerProps.navigation).toBeUndefined()
      expect(headerProps.description).toBe("pageDescription")
    })

    it("disables create without a workspace, rather than hiding it", async () => {
      activeProjectId = null
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(headerProps.primaryAction).toMatchObject({ disabled: true })
    })
  })

  describe("views and preferences", () => {
    it("opens on the board layout the default view declares", async () => {
      render(<IssueConsole />)
      expect(await screen.findByTestId("board-stub")).toBeInTheDocument()
    })

    it("follows the view's own layout when the rail switches view", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      // The `created` view ships a list layout.
      callProp(railProps, "onSelectView", "created")
      expect(await screen.findByTestId("list-stub")).toBeInTheDocument()
    })

    it("lets the filter bar override the view's layout", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      expect(await screen.findByTestId("list-stub")).toBeInTheDocument()
    })

    it("keeps each view's override apart", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")

      // `assigned` also declares a board layout and must not inherit the override.
      callProp(railProps, "onSelectView", "assigned")
      expect(await screen.findByTestId("board-stub")).toBeInTheDocument()

      callProp(railProps, "onSelectView", "all")
      expect(await screen.findByTestId("list-stub")).toBeInTheDocument()
    })

    it("survives a remount, which is what the old useState version could not do", async () => {
      const { unmount } = render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      unmount()

      render(<IssueConsole />)
      expect(await screen.findByTestId("list-stub")).toBeInTheDocument()
    })
  })

  describe("rail wiring", () => {
    it("scopes the my-agents view to the viewer's own Characters and squads", async () => {
      viewerForTest = { selfKey: "human:self", agentKeys: ["agent:a1"] }
      mockListAll.mockResolvedValue({
        items: [
          item({ assignee: { kind: "agent", id: "a1", label: "Scout" } }),
          item({ sourceId: "i2", assignee: { kind: "agent", id: "stranger" } }),
        ],
        errors: [],
      })
      render(<IssueConsole />)
      await waitFor(() =>
        expect((railProps.viewCounts as Record<string, number>)["my-agents"]).toBe(1)
      )
    })

    it("draws my-agents as assignee swimlanes, with names, and follows Display changes", async () => {
      viewerForTest = { selfKey: "human:self", agentKeys: ["agent:a1"] }
      mockListAll.mockResolvedValue({
        items: [item({ assignee: { kind: "agent", id: "a1", label: "Scout" } })],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(boardProps.groupBy).toBe("status")
      callProp(railProps, "onSelectView", "my-agents")
      await waitFor(() => expect(boardProps.groupBy).toBe("assignee"))
      expect(boardProps.density).toBe("comfortable")
      expect((boardProps.assigneeLabels as Map<string, string>).get("agent:a1")).toBe("Scout")

      act(() => useIssueViewStore.getState().setDensity("my-agents", "compact"))
      act(() => useIssueViewStore.getState().setGroupBy("my-agents", "priority"))
      await waitFor(() => expect(boardProps.groupBy).toBe("priority"))
      expect(boardProps.density).toBe("compact")
    })

    it("counts every view from the unfiltered scope", async () => {
      mockListAll.mockResolvedValue({
        items: [item(), item({ sourceId: "i2" })],
        errors: [],
      })
      render(<IssueConsole />)
      await waitFor(() => expect((railProps.viewCounts as Record<string, number>).all).toBe(2))
    })

    it("does not carry a container filter into another workspace, but does carry the layout", async () => {
      const { rerender } = render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(railProps, "onToggleProject", "p1")
      expect(railProps.activeProjectIds).toEqual(["p1"])
      activeProjectId = "w2"
      rerender(<IssueConsole />)
      expect(railProps.activeProjectIds).toEqual([])
      expect(screen.getByTestId("list-stub")).toBeInTheDocument()
      activeProjectId = "w1"
      rerender(<IssueConsole />)
      expect(railProps.activeProjectIds).toEqual(["p1"])
    })

    it("applies the ?project= deep link once, and only once", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole initialProjectId="p1" />)
      await waitFor(() =>
        expect((filterBarProps.filter as { issueProjectIds: string[] }).issueProjectIds).toEqual([
          "p1",
        ])
      )
      // Taking it off must stick: re-applying on every render would make the
      // container filter impossible to remove.
      callProp(
        filterBarProps,
        "onToggleProject" in railProps ? "onFilterChange" : "onFilterChange",
        {
          query: "",
          labelIds: [],
          priorities: [],
          assignees: [],
          sources: [],
          issueProjectIds: [],
        }
      )
      await waitFor(() =>
        expect((filterBarProps.filter as { issueProjectIds: string[] }).issueProjectIds).toEqual([])
      )
    })

    it("never writes a deep link into the saved view (audit deep link)", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      const saved = JSON.stringify(useIssueViewStore.getState().overrides)
      render(<IssueConsole initialProjectId="p1" />)
      await waitFor(() =>
        expect((filterBarProps.filter as { issueProjectIds: string[] }).issueProjectIds).toEqual([
          "p1",
        ])
      )
      expect(JSON.stringify(useIssueViewStore.getState().overrides)).toBe(saved)
    })

    it("follows a second deep link on the same page instead of keeping the first", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      const { rerender } = render(<IssueConsole initialProjectId="p1" />)
      await waitFor(() =>
        expect((filterBarProps.filter as { issueProjectIds: string[] }).issueProjectIds).toEqual([
          "p1",
        ])
      )
      rerender(<IssueConsole initialProjectId="p2" />)
      await waitFor(() =>
        expect((filterBarProps.filter as { issueProjectIds: string[] }).issueProjectIds).toEqual([
          "p2",
        ])
      )
      // Leaving the link (the URL no longer names a project) shows the saved view.
      rerender(<IssueConsole />)
      await waitFor(() =>
        expect((filterBarProps.filter as { issueProjectIds: string[] }).issueProjectIds).toEqual([])
      )
    })

    it("opens the issue a link names even when the saved filter hides its row", async () => {
      mockListAll.mockResolvedValue({ items: [item({ issueProjectId: "p1" })], errors: [] })
      const view = useIssueViewStore.getState()
      view.setFilter(view.viewId, "w1", {
        query: "",
        labelIds: [],
        priorities: [],
        assignees: [],
        sources: [],
        issueProjectIds: ["other"],
      })
      render(<IssueConsole initialSelectedId="i1" />)
      await screen.findByTestId("board-stub")
      expect(await screen.findByTestId("detail-stub")).toBeInTheDocument()
      expect((boardProps.items as unknown[]).length).toBe(0)
    })

    it("selects the issue a new ?id= names while the board is open", async () => {
      mockListAll.mockResolvedValue({
        items: [item(), item({ unifiedId: "local:i2", sourceId: "i2", identifier: "MERC-2" })],
        errors: [],
      })
      const { rerender } = render(<IssueConsole initialSelectedId="i1" />)
      await screen.findByTestId("detail-stub")
      expect((detailProps.item as UnifiedIssueItem).unifiedId).toBe("local:i1")
      rerender(<IssueConsole initialSelectedId="i2" />)
      await waitFor(() => expect((detailProps.item as UnifiedIssueItem).unifiedId).toBe("local:i2"))
    })

    it("applies the ?cycle= deep link from the Cycles tab as a cycle filter", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole initialCycleId="c9" />)
      await waitFor(() =>
        expect((filterBarProps.filter as { cycleIds?: string[] }).cycleIds).toEqual(["c9"])
      )
    })

    it("applies the ?assignee= deep link from an agent's profile as an assignee filter", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole initialAssignee="agent:char_1" />)
      await waitFor(() =>
        expect((filterBarProps.filter as { assignees: string[] }).assignees).toEqual([
          "agent:char_1",
        ])
      )
    })

    it("turns a project click into a filter, not a navigation", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("rail-stub")
      callProp(railProps, "onToggleProject", "p1")
      await waitFor(() =>
        expect((filterBarProps.filter as { issueProjectIds: string[] }).issueProjectIds).toEqual([
          "p1",
        ])
      )
    })

    it("opens label management from the rail — the control was never wired before", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("rail-stub")
      expect(typeof railProps.onManageLabels).toBe("function")
      callProp(railProps, "onManageLabels")
      expect(await screen.findByTestId("manage-labels-stub")).toBeInTheDocument()
    })

    it("turns a label click into a filter", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("rail-stub")
      callProp(railProps, "onToggleLabel", "l1")
      await waitFor(() =>
        expect((filterBarProps.filter as { labelIds: string[] }).labelIds).toEqual(["l1"])
      )
    })
  })

  describe("running runs", () => {
    it("passes the run index to the board — it used to be computed and dropped", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      runningIdsForTest = new Set(["i1"])
      render(<IssueConsole />)
      await waitFor(() =>
        expect(boardProps.runningIds as ReadonlySet<string>).toEqual(new Set(["local:i1"]))
      )
    })

    it("keys the squad runs by unified id, so the board can badge the card", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      const ref = { runId: "r1", teamId: "team-1", teamName: "Docs", status: "running" }
      squadRunsForTest = new Map([["i1", ref]])
      render(<IssueConsole />)
      await waitFor(() =>
        expect(boardProps.squadRuns as ReadonlyMap<string, unknown>).toEqual(
          new Map([["local:i1", ref]])
        )
      )
    })

    it("shows the agents-working badge only when something is running", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(screen.queryByTestId("issue-agents-working")).not.toBeInTheDocument()
    })

    it("shows it once a run is in flight", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      runningIdsForTest = new Set(["i1"])
      render(<IssueConsole />)
      expect(await screen.findByTestId("issue-agents-working")).toBeInTheDocument()
    })

    it("hides the degraded badge when every source is healthy", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(screen.queryByTestId("issue-source-errors")).not.toBeInTheDocument()
    })

    it("surfaces a degraded source instead of silently under-reporting", async () => {
      mockListAll.mockResolvedValue({
        items: [],
        errors: [{ kind: "github", error: new Error("boom") }],
      })
      render(<IssueConsole />)
      expect(await screen.findByTestId("issue-source-errors")).toBeInTheDocument()
    })

    it("draws one status chip, ranked, and moves the other states after the description", async () => {
      mockListAll.mockResolvedValue({
        items: [item()],
        errors: [{ kind: "github", error: new Error("boom") }],
      })
      runningIdsForTest = new Set(["i1"])
      collabStaleForTest = true
      render(<IssueConsole />)
      await waitFor(() =>
        expect(headerProps.status).toMatchObject({
          tone: "danger",
          testId: "issue-source-errors",
        })
      )
      const context = await screen.findByTestId("issue-header-context")
      expect(context).toContainElement(screen.getByTestId("collab-refresh-stale"))
      expect(context).toContainElement(screen.getByTestId("issue-agents-working"))
    })

    it("shows a stale mirror as a warning chip", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      collabStaleForTest = true
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(headerProps.status).toMatchObject({
        label: "freshness.stale",
        tone: "warning",
        testId: "collab-refresh-stale",
      })
      expect(headerProps.context).toBeUndefined()
    })

    it("shows agents at work as the active chip when nothing is wrong", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      runningIdsForTest = new Set(["i1"])
      render(<IssueConsole />)
      await waitFor(() =>
        expect(headerProps.status).toMatchObject({ tone: "active", testId: "issue-agents-working" })
      )
    })
  })

  describe("drops", () => {
    it("persists a same-column reorder onto the card it was dropped on", async () => {
      mockListAll.mockResolvedValue({
        items: [item(), item({ sourceId: "i2", order: 1 })],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", {
        type: "reorder",
        unifiedId: "local:i1",
        overUnifiedId: "local:i2",
      })
      await waitFor(() =>
        expect(mockReorderIssues).toHaveBeenCalledWith([
          { sourceId: "i2", order: 0 },
          { sourceId: "i1", order: 1 },
        ])
      )
    })

    it("does not write a drag order the chosen sort would hide", async () => {
      mockListAll.mockResolvedValue({
        items: [item(), item({ sourceId: "i2", order: 1 })],
        errors: [],
      })
      act(() => {
        const view = useIssueViewStore.getState()
        view.setSort(view.viewId, "title")
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(boardProps.order).toBe("given")
      callProp(boardProps, "onDrop", {
        type: "reorder",
        unifiedId: "local:i1",
        overUnifiedId: "local:i2",
      })
      await waitFor(() => expect(toastCalls).toContainEqual(["info", "board.reorderNeedsManual"]))
      expect(mockReorderIssues).not.toHaveBeenCalled()
    })

    it("keeps the chosen sort inside the list's groups (audit A15)", async () => {
      mockListAll.mockResolvedValue({
        items: [
          item({ title: "Zeta", order: 0 }),
          item({ sourceId: "i2", title: "Alpha", order: 1 }),
        ],
        errors: [],
      })
      act(() => {
        const view = useIssueViewStore.getState()
        view.setSort(view.viewId, "title")
        view.setLayout(view.viewId, "list")
      })
      render(<IssueConsole />)
      await screen.findByTestId("list-stub")
      await waitFor(() =>
        expect(
          (listProps.groups as Array<{ items: UnifiedIssueItem[] }>)[0].items.map((i) => i.title)
        ).toEqual(["Alpha", "Zeta"])
      )
    })

    it("places a lane's reorder among the whole column, not the lane", async () => {
      // Lane "agent:a1" shows i1 and i3; i2 (another lane) sits between them in
      // the column. Dropping i1 on i3 must land after i3 in the full column.
      const agent = { kind: "agent" as const, id: "a1" }
      mockListAll.mockResolvedValue({
        items: [
          item({ sourceId: "i1", order: 0, assignee: agent }),
          item({ sourceId: "i2", order: 1 }),
          item({ sourceId: "i3", order: 2, assignee: agent }),
        ],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", {
        type: "reorder",
        unifiedId: "local:i1",
        overUnifiedId: "local:i3",
      })
      await waitFor(() =>
        expect(mockReorderIssues).toHaveBeenCalledWith([
          { sourceId: "i2", order: 0 },
          { sourceId: "i3", order: 1 },
          { sourceId: "i1", order: 2 },
        ])
      )
    })

    it("ignores a reorder onto a card no longer on the board", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", {
        type: "reorder",
        unifiedId: "local:i1",
        overUnifiedId: "local:gone",
      })
      await act(async () => undefined)
      expect(mockReorderIssues).not.toHaveBeenCalled()
    })

    it("reports a denial returned by the write boundary itself, not just by the reducer", async () => {
      mockMoveIssue.mockResolvedValueOnce("runtime-owned")
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      await waitFor(() =>
        expect(toastCalls).toContainEqual(["error", "board.denied.runtime-owned:source.local"])
      )
    })

    it("stays quiet when the row simply vanished under the drop", async () => {
      mockMoveIssue.mockResolvedValueOnce("issue-not-found")
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      await waitFor(() => expect(mockMoveIssue).toHaveBeenCalled())
      expect(toastCalls).toEqual([])
    })

    it("writes a move through the guarded store call", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      await waitFor(() =>
        expect(mockMoveIssue).toHaveBeenCalledWith({
          id: "i1",
          to: "done",
          by: { kind: "human" },
        })
      )
    })

    it("puts the card where it was dropped, in the write that moves it", async () => {
      mockListAll.mockResolvedValue({
        items: [
          item({ order: 5 }),
          item({ sourceId: "d1", status: "done", order: 0 }),
          item({ sourceId: "d2", status: "done", order: 1 }),
        ],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", {
        type: "move",
        unifiedId: "local:i1",
        to: "done",
        beforeUnifiedId: "local:d2",
      })
      await waitFor(() =>
        expect(mockMoveIssue).toHaveBeenCalledWith({
          id: "i1",
          to: "done",
          by: { kind: "human" },
          placement: [
            { sourceId: "i1", order: 1 },
            { sourceId: "d2", order: 2 },
          ],
        })
      )
      expect(mockReorderIssues).not.toHaveBeenCalled()
    })

    it("keeps the rows a filter hides in their place around the dropped card", async () => {
      mockListAll.mockResolvedValue({
        items: [
          item({ order: 5, priority: "high" }),
          item({ sourceId: "d1", status: "done", order: 0, priority: "high" }),
          item({ sourceId: "hidden", status: "done", order: 1 }),
        ],
        errors: [],
      })
      const view = useIssueViewStore.getState()
      act(() =>
        view.setFilter(view.viewId, "w1", {
          ...EMPTY_ISSUE_FILTER,
          priorities: ["high"],
        })
      )
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      await waitFor(() =>
        expect(mockMoveIssue).toHaveBeenCalledWith(
          expect.objectContaining({
            placement: [
              { sourceId: "i1", order: 1 },
              { sourceId: "hidden", order: 2 },
            ],
          })
        )
      )
    })

    it("sends a shared card's new column to its source", async () => {
      const shared = item({ kind: "collab", sourceId: "iss_1" })
      mockListAll.mockResolvedValue({ items: [shared], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "collab:iss_1", to: "in_review" })
      await waitFor(() =>
        expect(mockApplyBulk).toHaveBeenCalledWith(
          [shared],
          { kind: "status", to: "in_review" },
          { kind: "human" },
          expect.any(Set),
          expect.anything()
        )
      )
      expect(mockMoveIssue).not.toHaveBeenCalled()
    })

    it("localizes a denial instead of writing", async () => {
      mockListAll.mockResolvedValue({ items: [item({ kind: "github" })], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", {
        type: "denied",
        unifiedId: "github:i1",
        reason: "federated-read-only",
      })
      await waitFor(() =>
        expect(toastCalls).toContainEqual([
          "error",
          "board.denied.federated-read-only:source.github",
        ])
      )
      expect(mockMoveIssue).not.toHaveBeenCalled()
    })

    it("ignores a drop on a federated row that reached the writer anyway", async () => {
      mockListAll.mockResolvedValue({ items: [item({ kind: "github" })], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "github:i1", to: "done" })
      await waitFor(() => expect(mockMoveIssue).not.toHaveBeenCalled())
    })
  })

  describe("completion hold (ADR-0264 §2)", () => {
    const HOLD = { rootRunId: "root-1", profile: "code", since: 1 }
    const held = () => item({ status: "in_review", completionHold: HOLD })

    async function confirmHeld(reason: string | undefined) {
      await act(async () => {
        await (heldDialogProps.onConfirm as (r: string | undefined) => Promise<void>)(reason)
      })
    }

    it("asks a person for a reason before a drag completes a held issue", async () => {
      mockListAll.mockResolvedValue({ items: [held()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      await screen.findByTestId("complete-held-stub")
      expect((heldDialogProps.items as UnifiedIssueItem[]).map((i) => i.unifiedId)).toEqual([
        "local:i1",
      ])
      expect(mockMoveIssue).not.toHaveBeenCalled()
      await confirmHeld("Verified by hand")
      expect(mockMoveIssue).toHaveBeenCalledWith({
        id: "i1",
        to: "done",
        by: { kind: "human" },
        overrideReason: "Verified by hand",
      })
    })

    it("moves without a reason when the person gives none", async () => {
      mockListAll.mockResolvedValue({ items: [held()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      await screen.findByTestId("complete-held-stub")
      await confirmHeld(undefined)
      expect(mockMoveIssue).toHaveBeenCalledWith({ id: "i1", to: "done", by: { kind: "human" } })
    })

    it("does not ask once the cycle was accepted, or for other columns", async () => {
      const accepted = item({
        status: "in_review",
        completionHold: {
          ...HOLD,
          accepted: { at: 2, by: { kind: "human" }, runId: "r", deliveryId: "d", digest: "x" },
        },
      })
      mockListAll.mockResolvedValue({
        items: [accepted, item({ sourceId: "i2", status: "todo", completionHold: HOLD })],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i2", to: "in_review" })
      await waitFor(() => expect(mockMoveIssue).toHaveBeenCalledTimes(2))
      expect(screen.queryByTestId("complete-held-stub")).not.toBeInTheDocument()
    })

    it("asks before a bulk completion and applies the whole selection with the reason", async () => {
      mockListAll.mockResolvedValue({ items: [held()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(listProps, "onToggleCheck", "local:i1", { shiftKey: false })
      await screen.findByTestId("bulk-stub")
      await act(async () => {
        ;(bulkProps.onAction as (a: unknown) => void)({ kind: "status", to: "done" })
      })
      await screen.findByTestId("complete-held-stub")
      expect(mockApplyBulk).not.toHaveBeenCalled()
      await confirmHeld("Shipped")
      expect(mockApplyBulk).toHaveBeenCalledWith(
        [expect.objectContaining({ unifiedId: "local:i1" })],
        { kind: "status", to: "done", overrideReason: "Shipped" },
        { kind: "human" },
        expect.any(Set),
        { cycleProjects: new Map() }
      )
    })

    it("closes without writing when the person keeps it open", async () => {
      mockListAll.mockResolvedValue({ items: [held()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onDrop", { type: "move", unifiedId: "local:i1", to: "done" })
      await screen.findByTestId("complete-held-stub")
      callProp(heldDialogProps, "onOpenChange", false)
      await waitFor(() =>
        expect(screen.queryByTestId("complete-held-stub")).not.toBeInTheDocument()
      )
      expect(mockMoveIssue).not.toHaveBeenCalled()
    })
  })

  describe("bulk actions", () => {
    async function selectOne() {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(listProps, "onToggleCheck", "local:i1", { shiftKey: false })
      await screen.findByTestId("bulk-stub")
    }

    it("shows nothing until something is ticked", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(screen.queryByTestId("bulk-stub")).not.toBeInTheDocument()
    })

    it("hands the ticked issues to the toolbar", async () => {
      await selectOne()
      expect((bulkProps.items as UnifiedIssueItem[]).map((i) => i.unifiedId)).toEqual(["local:i1"])
    })

    it("applies an action and reports the count", async () => {
      await selectOne()
      await act(async () => {
        ;(bulkProps.onAction as (a: unknown) => void)({ kind: "priority", to: "high" })
      })
      expect(mockApplyBulk).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ unifiedId: "local:i1" })]),
        { kind: "priority", to: "high" },
        { kind: "human" },
        expect.any(Set),
        { cycleProjects: new Map() }
      )
      expect(toastCalls).toContainEqual(["success", "bulk.applied:1"])
    })

    it("says how many were skipped rather than claiming them all", async () => {
      mockApplyBulk.mockResolvedValueOnce({ applied: 1, queued: 0, skipped: 2, failed: 0 })
      await selectOne()
      await act(async () => {
        ;(bulkProps.onAction as (a: unknown) => void)({ kind: "priority", to: "high" })
      })
      expect(toastCalls).toContainEqual(["warning", "bulk.applied:1 · bulk.skipped:2"])
    })

    it("says an edit handed to the shared queue is waiting, not written", async () => {
      mockApplyBulk.mockResolvedValueOnce({ applied: 1, queued: 2, skipped: 0, failed: 1 })
      await selectOne()
      await act(async () => {
        ;(bulkProps.onAction as (a: unknown) => void)({ kind: "priority", to: "high" })
      })
      expect(toastCalls).toContainEqual(["error", "bulk.applied:1 · bulk.queued:2 · bulk.failed:1"])
    })

    it("explains a total refusal with the guard's own reason", async () => {
      mockApplyBulk.mockResolvedValueOnce({
        applied: 0,
        queued: 0,
        skipped: 1,
        failed: 0,
        reason: "runtime-owned",
      })
      await selectOne()
      await act(async () => {
        ;(bulkProps.onAction as (a: unknown) => void)({ kind: "status", to: "done" })
      })
      expect(toastCalls).toContainEqual(["error", "board.denied.runtime-owned:source.local"])
    })

    it("names why a shared row cannot take the assignee (ADR-0149 §10)", async () => {
      mockCollabSelf = null
      mockCanApplyBulk.mockReturnValueOnce({
        ok: false,
        reason: "collab-actor",
        refusal: "anonymous-human",
      })
      mockApplyBulk.mockResolvedValueOnce({ applied: 0, queued: 0, skipped: 1, failed: 0 })
      await selectOne()
      await act(async () => {
        ;(bulkProps.onAction as (a: unknown) => void)({
          kind: "assignee",
          to: { kind: "human", label: "Me" },
        })
      })
      expect(mockApplyBulk).toHaveBeenCalledWith(
        expect.any(Array),
        { kind: "assignee", to: { kind: "human", label: "Me" } },
        { kind: "human" },
        expect.any(Set),
        { collabSelfUserId: null, cycleProjects: new Map() }
      )
      expect(toastCalls).toContainEqual(["error", "assignee.sharedRefusal.anonymous-human"])
    })

    it("hands the toolbar the members, re-asking only for an all-shared selection", async () => {
      const bob = {
        key: "human:usr_bob",
        actor: { kind: "human", id: "usr_bob", label: "Bob" },
        group: "member",
      }
      mockMemberOptions = [bob]
      await selectOne()
      expect(bulkProps.memberOptions).toEqual([bob])
      // The ticked row is local: nothing to refresh the roster for.
      expect(bulkProps.onAssigneeMenuOpen).toBeUndefined()
    })

    it("re-asks for the roster when an all-shared selection opens its assignee menu", async () => {
      mockListAll.mockResolvedValue({
        items: [item({ kind: "collab", sourceId: "iss_1" })],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(listProps, "onToggleCheck", "collab:iss_1", { shiftKey: false })
      await screen.findByTestId("bulk-stub")
      ;(bulkProps.onAssigneeMenuOpen as () => void)()
      expect(mockReloadMembers).toHaveBeenCalledTimes(1)
    })

    it("reports a failure as a failure", async () => {
      mockApplyBulk.mockResolvedValueOnce({ applied: 0, queued: 0, skipped: 0, failed: 2 })
      await selectOne()
      await act(async () => {
        ;(bulkProps.onAction as (a: unknown) => void)({ kind: "delete" })
      })
      expect(toastCalls).toContainEqual(["error", "bulk.failed:2"])
    })

    it("clears the selection when the rows leave the result set", async () => {
      await selectOne()
      act(() => {
        mockListAll.mockResolvedValue({ items: [], errors: [] })
      })
      callProp(filterBarProps, "onFilterChange", {
        query: "nothing-matches-this",
        labelIds: [],
        priorities: [],
        assignees: [],
        sources: [],
        issueProjectIds: [],
      })
      await waitFor(() => expect(screen.queryByTestId("bulk-stub")).not.toBeInTheDocument())
    })
  })

  describe("delete", () => {
    it("keeps the dialog shut until something asks for it", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(screen.queryByTestId("delete-dialog-stub")).not.toBeInTheDocument()
    })

    it("drops the inspector and the selection once the deleted row is gone", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onSelect", "local:i1")
      await screen.findByTestId("detail-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(listProps, "onToggleCheck", "local:i1", { shiftKey: false })
      callProp(bulkProps, "onRequestDelete")
      await screen.findByTestId("delete-dialog-stub")
      await act(async () => {
        await (deleteDialogProps.onConfirm as () => Promise<void>)()
      })
      // The cascade reaches the board as a source change, like any write.
      act(() => pushSnapshot({ items: [], errors: [] }))
      await waitFor(() => expect(screen.queryByTestId("detail-stub")).not.toBeInTheDocument())
      expect(screen.queryByTestId("bulk-stub")).not.toBeInTheDocument()
    })

    it("asks only about the rows it can delete, and keeps the rest selected (audit A16)", async () => {
      const mirror = item({ unifiedId: "github:o/r#7", kind: "github", sourceId: "o/r#7" })
      mockListAll.mockResolvedValue({ items: [item(), mirror], errors: [] })
      mockCanApplyBulk.mockImplementation((target: unknown) => ({
        ok: (target as UnifiedIssueItem).kind === "local",
      }))
      mockApplyBulk.mockResolvedValueOnce({ applied: 0, queued: 0, skipped: 0, failed: 1 })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(listProps, "onToggleCheck", "local:i1", { shiftKey: false })
      callProp(listProps, "onToggleCheck", "github:o/r#7", { shiftKey: false })
      expect(screen.getByTestId("bulk-stub")).toHaveTextContent("2")
      callProp(bulkProps, "onRequestDelete")
      await screen.findByTestId("delete-dialog-stub")
      expect((deleteDialogProps.items as UnifiedIssueItem[]).map((row) => row.unifiedId)).toEqual([
        "local:i1",
      ])
      expect(deleteDialogProps.kept).toBe(1)
      await act(async () => {
        await (deleteDialogProps.onConfirm as () => Promise<void>)()
      })
      expect(mockApplyBulk).toHaveBeenLastCalledWith(
        [expect.objectContaining({ unifiedId: "local:i1" })],
        { kind: "delete" },
        expect.anything(),
        expect.anything(),
        expect.anything()
      )
      expect(toastCalls).toContainEqual(["error", "bulk.failed:1"])
      // The failed row and the row nothing could delete are still selected.
      expect(screen.getByTestId("bulk-stub")).toHaveTextContent("2")
      mockCanApplyBulk.mockImplementation(() => ({ ok: true }))
    })

    it("opens with the issues it would delete", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(listProps, "onToggleCheck", "local:i1", { shiftKey: false })
      callProp(bulkProps, "onRequestDelete")
      expect(await screen.findByTestId("delete-dialog-stub")).toBeInTheDocument()
      expect(deleteDialogProps.items as UnifiedIssueItem[]).toHaveLength(1)
    })
  })

  describe("context menu", () => {
    /**
     * The wrapper's props, read off the element it returns.
     *
     * Calling `renderItemMenu` builds an element; it does not render one, so
     * the mock component's own capture stays empty. Reading `.props` is what
     * actually proves what the console handed the menu.
     */
    function invokeMenu(props: Record<string, unknown>, target: UnifiedIssueItem) {
      const build = props.renderItemMenu as (
        item: UnifiedIssueItem,
        children: React.ReactNode
      ) => React.ReactElement<Record<string, unknown>>
      return build(target, null).props
    }

    it("wraps every card so the shared menu is reachable from the board", async () => {
      const card = item()
      mockListAll.mockResolvedValue({ items: [card], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(invokeMenu(boardProps, card).item).toBe(card)
    })

    it("wraps every row in the list too", async () => {
      const card = item()
      mockListAll.mockResolvedValue({ items: [card], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      expect(invokeMenu(listProps, card).item).toBe(card)
    })

    it("hands write menus LOCAL labels only, never GitHub's projections", async () => {
      // Applying a `github:` id to a local issue would store a reference that
      // resolves only while that GitHub row happens to be on the board.
      const card = item()
      labelsForTest = [
        { id: "lbl_local", scope: "issue", name: "bug", sortOrder: 0, createdAt: 0, updatedAt: 0 },
      ]
      mockListAll.mockResolvedValue({
        items: [card, item({ kind: "github", sourceId: "o/r#1", labelIds: ["github:remote"] })],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("rail-stub")

      const menuLabels = (invokeMenu(boardProps, card).labels as Array<{ id: string }>).map(
        (label) => label.id
      )
      expect(menuLabels).toEqual(["lbl_local"])

      // The rail keeps the merged catalogue, because filtering by a GitHub
      // label is legitimate.
      const railLabels = (railProps.labels as Array<{ id: string }>).map((label) => label.id)
      expect(railLabels).toEqual(expect.arrayContaining(["lbl_local", "github:remote"]))
    })

    it("hands every menu the workspace's members, and re-asks only when a shared row's menu opens", async () => {
      const bob = {
        key: "human:usr_bob",
        actor: { kind: "human", id: "usr_bob", label: "Bob" },
        group: "member",
      }
      mockMemberOptions = [bob]
      const local = item()
      const shared = item({ kind: "collab", sourceId: "iss_1" })
      mockListAll.mockResolvedValue({ items: [local, shared], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")

      expect(mockMembersFor).toHaveBeenCalledWith("w1")
      expect(invokeMenu(boardProps, shared).memberOptions).toEqual([bob])
      expect(invokeMenu(boardProps, local).onMenuOpen).toBeUndefined()
      ;(invokeMenu(boardProps, shared).onMenuOpen as () => void)()
      expect(mockReloadMembers).toHaveBeenCalledTimes(1)
    })

    it("routes a single-issue action through the same reporting path as a bulk one", async () => {
      const card = item()
      mockListAll.mockResolvedValue({ items: [card], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      const menu = invokeMenu(boardProps, card)
      await act(async () => {
        ;(menu.onAction as (a: unknown) => void)({ kind: "priority", to: "low" })
      })
      expect(mockApplyBulk).toHaveBeenCalledWith(
        [card],
        { kind: "priority", to: "low" },
        { kind: "human" },
        expect.any(Set),
        { cycleProjects: new Map() }
      )
      expect(toastCalls).toContainEqual(["success", "bulk.applied:1"])
    })
  })

  describe("inspector", () => {
    it("stays shut until a row is selected", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      expect(screen.queryByTestId("detail-stub")).not.toBeInTheDocument()
    })

    it("opens on a deep-linked local issue", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole initialSelectedId="i1" />)
      expect(await screen.findByTestId("detail-stub")).toBeInTheDocument()
    })

    it("opens on a deep-linked shared issue, whose id looks like a local one", async () => {
      // A local and a collaboration issue can share an id; the source decides.
      mockListAll.mockResolvedValue({
        items: [item({ title: "Local twin" }), item({ kind: "collab", title: "Shared" })],
        errors: [],
      })
      render(<IssueConsole initialSelectedId="i1" initialSelectedSource="collab" />)
      expect(await screen.findByTestId("detail-stub")).toBeInTheDocument()
      expect((detailProps.item as UnifiedIssueItem | undefined)?.unifiedId).toBe("collab:i1")
    })

    it("opens on the selected row and resolves its labels through the catalogue", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onSelect", "local:i1")
      expect(await screen.findByTestId("detail-stub")).toBeInTheDocument()
      expect(detailProps.labelsById).toBeInstanceOf(Map)
    })

    it("says so when the refetch after a write-back fails, without re-reading", async () => {
      mockRefreshAfterWrite.mockRejectedValueOnce(new Error("offline"))
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onSelect", "local:i1")
      await screen.findByTestId("detail-stub")
      await act(async () => {
        await (detailProps.onWritebackCompleted as (repo: string) => Promise<void>)("acme/app")
      })
      // The live read already follows the mirror; nothing re-subscribes.
      expect(mockListAll).toHaveBeenCalledTimes(1)
      // The write landed; the stale mirror is said, not swallowed.
      expect(toastCalls).toContainEqual(["warning", "writeback.refreshFailed:offline"])
    })

    it("opens a shared create once delivered", async () => {
      mockListAll.mockResolvedValue({
        items: [item(), item({ kind: "collab", sourceId: "srv-1" })],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      act(() => (createProps.onSharedQueued as (id: string) => void)("op-1"))
      expect(toastCalls).toContainEqual(["info", "create.sharedQueued"])
      expect(mockFollowQueuedCreate).toHaveBeenCalledWith("op-1", expect.any(Function))
      act(() => mockFollowQueuedCreate.mock.calls[0]![1]({ kind: "delivered", entityId: "srv-1" }))
      expect(await screen.findByTestId("detail-stub")).toBeInTheDocument()
      expect((detailProps.item as UnifiedIssueItem | undefined)?.unifiedId).toBe("collab:srv-1")
    })

    it("does not jump to a delivered shared create once the person opened another issue", async () => {
      mockListAll.mockResolvedValue({
        items: [item(), item({ kind: "collab", sourceId: "srv-1" })],
        errors: [],
      })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      act(() => (createProps.onSharedQueued as (id: string) => void)("op-1"))
      act(() => callProp(boardProps, "onSelect", "local:i1"))
      await screen.findByTestId("detail-stub")
      act(() => mockFollowQueuedCreate.mock.calls[0]![1]({ kind: "delivered", entityId: "srv-1" }))
      expect((detailProps.item as UnifiedIssueItem | undefined)?.unifiedId).toBe("local:i1")
    })

    it("reports a drop the write boundary refused to take", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      mockMoveIssue.mockRejectedValueOnce(new Error("Unknown issue status 'x'"))
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      await act(async () => {
        await (boardProps.onDrop as (action: unknown) => Promise<void>)({
          type: "move",
          unifiedId: "local:i1",
          to: "done",
        })
      })
      expect(toastCalls).toContainEqual(["error", "Unknown issue status 'x'"])
    })

    it("reads a GitHub write-back back from the written repository only", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onSelect", "local:i1")
      await screen.findByTestId("detail-stub")
      await act(async () => {
        await (detailProps.onWritebackCompleted as (repo: string) => Promise<void>)("acme/app")
      })
      expect(mockRefreshAfterWrite).toHaveBeenCalledWith("acme/app", {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      expect(mockRunIssueSync).not.toHaveBeenCalled()
      expect(toastCalls.some(([kind]) => kind === "warning")).toBe(false)
    })
  })

  describe("labels", () => {
    it("resolves GitHub's namespaced ids so no raw `github:` string reaches the UI", async () => {
      mockListAll.mockResolvedValue({
        items: [item({ kind: "github", labelIds: ["github:bug"] })],
        errors: [],
      })
      render(<IssueConsole />)
      await waitFor(() =>
        expect(
          (boardProps.labelsById as Map<string, { name: string }>).get("github:bug")?.name
        ).toBe("bug")
      )
    })
  })

  describe("view preferences", () => {
    it("resets one view back to what it declares", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(filterBarProps, "onLayoutChange", "list")
      await screen.findByTestId("list-stub")
      callProp(filterBarProps, "onResetView")
      expect(await screen.findByTestId("board-stub")).toBeInTheDocument()
    })
  })

  describe("keyboard", () => {
    it("opens the create dialog on `c`", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }))
      })
      expect(await screen.findByTestId("create-dialog-stub")).toBeInTheDocument()
    })

    it("opens the cursor row on Enter", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      // The cursor walks the rows, so wait for the fan-out to deliver them —
      // the board stub renders with zero items too.
      await waitFor(() => expect((boardProps.items as unknown[]).length).toBe(1))
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }))
      })
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
      })
      expect(await screen.findByTestId("detail-stub")).toBeInTheDocument()
    })

    it("ticks the cursor row on x, and Escape clears the selection", async () => {
      mockListAll.mockResolvedValue({ items: [item()], errors: [] })
      render(<IssueConsole />)
      await waitFor(() => expect((boardProps.items as unknown[]).length).toBe(1))
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }))
      })
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }))
      })
      expect(await screen.findByTestId("bulk-stub")).toBeInTheDocument()
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
      })
      await waitFor(() => expect(screen.queryByTestId("bulk-stub")).not.toBeInTheDocument())
    })

    it("does not open it while typing", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      const input = document.createElement("input")
      document.body.appendChild(input)
      act(() => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }))
      })
      expect(screen.queryByTestId("create-dialog-stub")).not.toBeInTheDocument()
      input.remove()
    })
  })

  describe("create surface", () => {
    it("opens the create page from a column's add-issue affordance", async () => {
      render(<IssueConsole />)
      await screen.findByTestId("board-stub")
      callProp(boardProps, "onAddIssue", "todo")
      expect(await screen.findByTestId("create-dialog-stub")).toBeInTheDocument()
    })
  })
})
