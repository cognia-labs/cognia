/**
 * @jest-environment jsdom
 */

let mockActiveProjectId: string | null = "w1"
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

let issuesResult: unknown[] = []
let projectsResult: unknown[] = []
let labelsResult: unknown[] = []
let eventsResult: unknown[] = []
let runsResult: unknown[] = []
let runningResult: Set<string> = new Set()
let isSyncing = false
// The body reads each table dexie-first now, so mounting also kicks a
// targeted pull. The stub dispatches on the query source the same way the
// `useClientLiveQuery` stub did, and exposes `isSyncing` so the skeleton
// branch can be asserted.
jest.mock("@/hooks/data/use-dexie-first-query", () => ({
  useDexieFirstQuery: ({ query }: { query: () => Promise<unknown> }) => {
    const source = query.toString()
    // The detail sheet reads the trail and the runs through the same hook, so
    // they need their own arms. Falling through to `issuesResult` handed the
    // sheet issue rows dressed as events.
    const data = source.includes("listIssueProjects")
      ? projectsResult
      : source.includes("listLabels")
        ? labelsResult
        : source.includes("listIssueEvents")
          ? eventsResult
          : source.includes("listIssueRuns")
            ? runsResult
            : source.includes("listActiveIssueRunIssueIds")
              ? runningResult
              : issuesResult
    return { data, isSyncing, lastSyncedAt: null, error: null }
  },
}))
jest.mock("@/lib/db/issues", () => ({ listIssues: jest.fn() }))
jest.mock("@/components/issues/tracker-tabs", () => ({
  TrackerTabs: ({ active, compact }: { active: string; compact?: boolean }) => (
    <nav data-testid="tabs-stub" data-compact={String(Boolean(compact))}>
      {active}
    </nav>
  ),
}))
let createProps: Record<string, unknown> = {}
jest.mock("./issue-create-sheet", () => ({
  IssueCreateSheet: (props: Record<string, unknown>) => {
    createProps = props
    return props.open ? <div data-testid="create-sheet-stub" /> : null
  },
}))
let actionsProps: Record<string, unknown> = {}
jest.mock("./issue-mobile-actions", () => ({
  IssueMobileActions: (props: Record<string, unknown>) => {
    actionsProps = props
    return <div data-testid="actions-stub" />
  },
}))
jest.mock("@/lib/db/issue-projects", () => ({ listIssueProjects: jest.fn() }))
jest.mock("@/lib/db/labels", () => ({ listLabels: jest.fn() }))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (selector: (s: { activeProjectId: string | null }) => unknown) =>
    selector({ activeProjectId: mockActiveProjectId }),
}))

import { fireEvent, render, screen } from "@testing-library/react"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { Issue } from "@cognia/plugin-contract/types/issues/index"
import { IssuesMobileBody } from "./issues-mobile-body"

let seq = 0
function issue(over: Partial<Issue> = {}): Issue {
  seq += 1
  const status = over.status ?? "todo"
  return {
    id: `i${seq}`,
    identifier: `MERC-${seq}`,
    number: seq,
    projectId: "w1",
    issueProjectId: "p1",
    title: `Issue ${seq}`,
    status,
    statusCategory: statusCategoryOf(status),
    priority: "none",
    createdBy: { kind: "human" },
    labelIds: [],
    order: 0,
    createdAt: seq,
    updatedAt: seq,
    ...over,
  }
}

beforeEach(() => {
  seq = 0
  issuesResult = []
  projectsResult = []
  labelsResult = []
  eventsResult = []
  runsResult = []
  runningResult = new Set()
  actionsProps = {}
  isSyncing = false
  mockActiveProjectId = "w1"
})

describe("IssuesMobileBody", () => {
  it("shows an empty state when there is nothing", () => {
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-empty")).toBeInTheDocument()
    // The count badge would only repeat the empty state.
    expect(screen.queryByText(/^summary/)).not.toBeInTheDocument()
  })

  it("shows the issue count once there are issues", () => {
    issuesResult = [issue()]
    render(<IssuesMobileBody />)
    expect(screen.getByText(/^summary/)).toBeInTheDocument()
  })

  it("marks a row waiting in triage", () => {
    issuesResult = [issue({ triage: "pending" }), issue()]
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-row-triage-i1")).toHaveTextContent("triage.badge")
    expect(screen.queryByTestId("issues-mobile-row-triage-i2")).not.toBeInTheDocument()
  })

  it("offers no create button on the empty board without a workspace to file into", () => {
    mockActiveProjectId = null
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-empty")).toBeInTheDocument()
    expect(screen.queryByTestId("issues-mobile-empty-create")).not.toBeInTheDocument()
  })

  it("offers to start the first issue from the empty board", () => {
    render(<IssuesMobileBody />)
    fireEvent.click(screen.getByTestId("issues-mobile-empty-create"))
    expect(screen.getByTestId("create-sheet-stub")).toBeInTheDocument()
  })

  it("gives the screen a way back to the hub that opened it", () => {
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("mobile-back-button")).toBeInTheDocument()
  })

  it("skeletonises the board rather than claiming it is empty mid-sync", () => {
    // "No issues" and "this phone has not pulled the board yet" are different
    // answers. Until these tables synced the second was always rendered as
    // the first, on every paired device.
    isSyncing = true
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-skeleton")).toBeInTheDocument()
    expect(screen.queryByTestId("issues-mobile-empty")).not.toBeInTheDocument()
  })

  it("groups by status and renders a row per issue", () => {
    issuesResult = [issue({ status: "todo" }), issue({ status: "done" })]
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-group-todo")).toBeInTheDocument()
    expect(screen.getByTestId("issues-mobile-group-done")).toBeInTheDocument()
    expect(screen.getByTestId("issues-mobile-row-i1")).toHaveTextContent("MERC-1")
  })

  it("offers no drag affordance and no inline editing on the rows", () => {
    issuesResult = [issue()]
    const { container } = render(<IssuesMobileBody />)
    expect(container.querySelector("[data-dragging]")).toBeNull()
    // Rows open the detail sheet, so they ARE buttons; what must not exist on
    // the list itself is an inline editor.
    expect(container.querySelector("input, textarea, select")).toBeNull()
  })

  it("shows the tracker tabs as full-width segments with issues active", () => {
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("tabs-stub")).toHaveTextContent("issues")
    expect(screen.getByTestId("tabs-stub")).toHaveAttribute("data-compact", "true")
  })

  it("opens the create sheet from the header with the workspace's containers", () => {
    projectsResult = [{ id: "p1", name: "Mercury" }]
    render(<IssuesMobileBody />)
    expect(screen.queryByTestId("create-sheet-stub")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("issues-mobile-create-trigger"))
    expect(screen.getByTestId("create-sheet-stub")).toBeInTheDocument()
    expect(createProps).toMatchObject({ projectId: "w1", projects: [{ id: "p1", name: "Mercury" }] })
  })

  it("highlights the deep-linked issue", () => {
    issuesResult = [issue(), issue()]
    render(<IssuesMobileBody initialSelectedId="i2" />)
    expect(screen.getByTestId("issues-mobile-row-i2").className).toContain("bg-accent")
    expect(screen.getByTestId("issues-mobile-row-i1").className).not.toContain("bg-accent")
  })

  describe("detail sheet", () => {
    it("opens the deep-linked issue instead of only tinting its row", async () => {
      issuesResult = [issue(), issue()]
      render(<IssuesMobileBody initialSelectedId="i2" />)
      expect(await screen.findByTestId("issues-mobile-detail")).toBeInTheDocument()
    })

    it("stays shut when nothing is deep-linked", () => {
      issuesResult = [issue()]
      render(<IssuesMobileBody />)
      expect(screen.queryByTestId("issues-mobile-detail")).not.toBeInTheDocument()
    })

    it("opens on tap", async () => {
      issuesResult = [issue()]
      render(<IssuesMobileBody />)
      fireEvent.click(screen.getByTestId("issues-mobile-row-i1"))
      expect(await screen.findByTestId("issues-mobile-detail")).toBeInTheDocument()
    })

    it("ignores a deep link to an issue that is not there", () => {
      issuesResult = [issue()]
      render(<IssuesMobileBody initialSelectedId="ghost" />)
      expect(screen.queryByTestId("issues-mobile-detail")).not.toBeInTheDocument()
    })
  })

  describe("deep-link filters", () => {
    const AGENT = { kind: "agent" as const, id: "a1", label: "Scout" }

    it("narrows to the linked container, cycle and assignee, shown as chips", () => {
      issuesResult = [
        issue({ issueProjectId: "p1", cycleId: "c1", assignee: AGENT }),
        issue({ issueProjectId: "p1", cycleId: "c2", assignee: AGENT }),
        issue({ issueProjectId: "p2", cycleId: "c1", assignee: AGENT }),
        issue({ issueProjectId: "p1", cycleId: "c1" }),
      ]
      render(
        <IssuesMobileBody initialProjectId="p1" initialCycleId="c1" initialAssignee="agent:a1" />
      )
      expect(screen.getByTestId("issues-mobile-row-i1")).toBeInTheDocument()
      for (const id of ["i2", "i3", "i4"]) {
        expect(screen.queryByTestId(`issues-mobile-row-${id}`)).not.toBeInTheDocument()
      }
      expect(screen.getByTestId("issue-filter-chip-assignees:agent:a1")).toHaveTextContent("Scout")
      expect(screen.getByTestId("issue-filter-chip-issueProjectIds:p1")).toBeInTheDocument()
      expect(screen.getByTestId("issue-filter-chip-cycleIds:c1")).toBeInTheDocument()
    })

    it("lets a chip be removed, widening the list again", () => {
      issuesResult = [issue({ issueProjectId: "p1" }), issue({ issueProjectId: "p2" })]
      render(<IssuesMobileBody initialProjectId="p1" />)
      expect(screen.queryByTestId("issues-mobile-row-i2")).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId("issue-filter-chip-remove-issueProjectIds:p1"))
      expect(screen.getByTestId("issues-mobile-row-i2")).toBeInTheDocument()
      expect(screen.queryByTestId("issue-filter-chips")).not.toBeInTheDocument()
    })

    it("says the filter matched nothing rather than that there are no issues", () => {
      issuesResult = [issue({ issueProjectId: "p1" })]
      render(<IssuesMobileBody initialProjectId="p-none" />)
      expect(screen.getByTestId("issues-mobile-filtered-empty")).toHaveTextContent(
        "mobile.filteredEmpty"
      )
      expect(screen.queryByTestId("issues-mobile-empty")).not.toBeInTheDocument()
      fireEvent.click(screen.getByText("toolbar.clearFilters"))
      expect(screen.getByTestId("issues-mobile-row-i1")).toBeInTheDocument()
    })

    it("still opens a deep-linked issue the filter would hide", async () => {
      issuesResult = [issue({ issueProjectId: "p2" })]
      render(<IssuesMobileBody initialSelectedId="i1" initialProjectId="p1" />)
      expect(await screen.findByTestId("issues-mobile-detail")).toBeInTheDocument()
    })
  })

  describe("rows this device cannot open", () => {
    it.each(["github", "collab", "agent-team", "agent-task"] as const)(
      "says a %s link cannot be opened here, and opens nothing",
      (source) => {
        issuesResult = [issue()]
        render(<IssuesMobileBody initialSelectedId="i1" initialSelectedSource={source} />)
        expect(screen.getByTestId("issues-mobile-unavailable")).toBeInTheDocument()
        expect(screen.queryByTestId("issues-mobile-detail")).not.toBeInTheDocument()
        expect(screen.queryByTestId("issues-mobile-row-i1")).not.toBeInTheDocument()
      }
    )

    it("shows this device's issues once dismissed", () => {
      issuesResult = [issue()]
      render(<IssuesMobileBody initialSelectedId="o/r#1" initialSelectedSource="github" />)
      fireEvent.click(screen.getByTestId("issues-mobile-unavailable-dismiss"))
      expect(screen.getByTestId("issues-mobile-row-i1")).toBeInTheDocument()
    })

    it("treats an explicit local source like no source at all", async () => {
      issuesResult = [issue()]
      render(<IssuesMobileBody initialSelectedId="i1" initialSelectedSource="local" />)
      expect(screen.queryByTestId("issues-mobile-unavailable")).not.toBeInTheDocument()
      expect(await screen.findByTestId("issues-mobile-detail")).toBeInTheDocument()
    })
  })

  it("tells the actions when an agent run holds the open issue", async () => {
    issuesResult = [issue(), issue()]
    runningResult = new Set(["i2"])
    const { unmount } = render(<IssuesMobileBody initialSelectedId="i2" />)
    await screen.findByTestId("actions-stub")
    expect(actionsProps.runActive).toBe(true)
    unmount()
    render(<IssuesMobileBody initialSelectedId="i1" />)
    await screen.findByTestId("actions-stub")
    expect(actionsProps.runActive).toBe(false)
  })

  it("marks an unassigned row explicitly", () => {
    issuesResult = [issue()]
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-row-i1")).toHaveTextContent("actor.unassigned")
  })

  it("shows the project chip once the name resolves", () => {
    issuesResult = [issue()]
    projectsResult = [{ id: "p1", name: "Mercury" }]
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-row-i1")).toHaveTextContent("Mercury")
  })

  it("renders resolved labels", () => {
    issuesResult = [issue({ labelIds: ["l1"] })]
    labelsResult = [{ id: "l1", scope: "issue", name: "bug", sortOrder: 0, createdAt: 0, updatedAt: 0 }]
    render(<IssuesMobileBody />)
    expect(screen.getByTestId("label-chip-l1")).toBeInTheDocument()
  })

  it("follows new deep-link filter and selection props while mounted", async () => {
    issuesResult = [
      issue({ issueProjectId: "p1", title: "Alpha issue" }),
      issue({ issueProjectId: "p2", title: "Beta issue" }),
    ]
    const { rerender } = render(<IssuesMobileBody initialSelectedId="i1" initialProjectId="p1" />)
    expect(await screen.findByRole("dialog")).toHaveTextContent("Alpha issue")
    expect(screen.getByTestId("issues-mobile-row-i1").className).toContain("bg-accent")
    expect(screen.queryByTestId("issues-mobile-row-i2")).not.toBeInTheDocument()

    // Switching deep link A → B replaces both the filter and the open detail sheet.
    rerender(<IssuesMobileBody initialSelectedId="i2" initialProjectId="p2" />)
    expect(await screen.findByRole("dialog")).toHaveTextContent("Beta issue")
    expect(screen.queryByTestId("issues-mobile-row-i1")).not.toBeInTheDocument()
    expect(screen.getByTestId("issues-mobile-row-i2").className).toContain("bg-accent")

    // Clearing link params clears the filter and closes the detail sheet.
    rerender(<IssuesMobileBody />)
    expect(screen.getByTestId("issues-mobile-row-i1")).toBeInTheDocument()
    expect(screen.getByTestId("issues-mobile-row-i2")).toBeInTheDocument()
    expect(screen.queryByTestId("issues-mobile-detail")).not.toBeInTheDocument()
  })

  it("updates unavailable-source state when switching between local and non-local deep links", async () => {
    issuesResult = [issue({ title: "Local one" })]
    const { rerender } = render(<IssuesMobileBody initialSelectedId="i1" />)
    expect(await screen.findByRole("dialog")).toHaveTextContent("Local one")

    rerender(<IssuesMobileBody initialSelectedId="o/r#1" initialSelectedSource="github" />)
    expect(screen.getByTestId("issues-mobile-unavailable")).toBeInTheDocument()
    expect(screen.queryByTestId("issues-mobile-detail")).not.toBeInTheDocument()

    // Dismissing the banner does not suppress a subsequent link to another remote issue.
    fireEvent.click(screen.getByTestId("issues-mobile-unavailable-dismiss"))
    expect(screen.queryByTestId("issues-mobile-unavailable")).not.toBeInTheDocument()

    rerender(<IssuesMobileBody initialSelectedId="o/r#2" initialSelectedSource="github" />)
    expect(screen.getByTestId("issues-mobile-unavailable")).toBeInTheDocument()

    rerender(<IssuesMobileBody initialSelectedId="i1" initialSelectedSource="local" />)
    expect(screen.queryByTestId("issues-mobile-unavailable")).not.toBeInTheDocument()
    expect(await screen.findByRole("dialog")).toHaveTextContent("Local one")
  })
})
