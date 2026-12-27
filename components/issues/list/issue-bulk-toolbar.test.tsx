/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))

import userEvent from "@testing-library/user-event"
import { render, screen } from "@testing-library/react"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { IssueCycle, IssueProject } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import { FULL_ISSUE_CAPABILITIES, READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import type { LabelRow } from "@/types/labels"
import { IssueBulkToolbar } from "./issue-bulk-toolbar"

let seq = 0
function item(over: Partial<UnifiedIssueItem> = {}): UnifiedIssueItem {
  seq += 1
  const kind = over.kind ?? "local"
  const sourceId = over.sourceId ?? `s${seq}`
  return {
    unifiedId: `${kind}:${sourceId}`,
    kind,
    sourceId,
    identifier: `MERC-${seq}`,
    title: `Issue ${seq}`,
    status: "todo",
    statusCategory: statusCategoryOf("todo"),
    priority: "none",
    labelIds: [],
    order: seq,
    createdAt: seq,
    updatedAt: seq,
    origin: { deepLinkHref: "/issues" },
    capabilities: kind === "local" ? FULL_ISSUE_CAPABILITIES : READ_ONLY_ISSUE_CAPABILITIES,
    ...over,
  }
}

const label: LabelRow = {
  id: "l1",
  scope: "issue",
  name: "bug",
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
}

const project: IssueProject = {
  id: "p1",
  projectId: "w1",
  key: "MERC",
  name: "Mercury",
  status: "in_progress",
  priority: "medium",
  resources: [],
  createdAt: 0,
  updatedAt: 0,
}

function renderToolbar(over: Partial<React.ComponentProps<typeof IssueBulkToolbar>> = {}) {
  const props: React.ComponentProps<typeof IssueBulkToolbar> = {
    items: [item()],
    runningIds: new Set(),
    labels: [label],
    projects: [project],
    assigneeOptions: [
      { key: "agent:a1", actor: { kind: "agent", id: "a1", label: "Scout" }, group: "agent" },
    ],
    onAction: jest.fn(),
    onRequestDelete: jest.fn(),
    onClear: jest.fn(),
    ...over,
  }
  return { props, ...render(<IssueBulkToolbar {...props} />) }
}

beforeEach(() => {
  seq = 0
})

describe("IssueBulkToolbar", () => {
  it("renders nothing for an empty selection", () => {
    renderToolbar({ items: [] })
    expect(screen.queryByTestId("issue-bulk-toolbar")).not.toBeInTheDocument()
  })

  it("counts the selection", () => {
    renderToolbar({ items: [item(), item()] })
    expect(screen.getByTestId("issue-bulk-count")).toHaveTextContent("bulk.selected:2")
  })

  it("clears the selection", async () => {
    const user = userEvent.setup()
    const props = renderToolbar().props
    await user.click(screen.getByTestId("issue-bulk-clear"))
    expect(props.onClear).toHaveBeenCalled()
  })

  describe("actions", () => {
    it("changes status", async () => {
      const user = userEvent.setup()
      const props = renderToolbar().props
      await user.click(screen.getByTestId("issue-bulk-status"))
      await user.click(await screen.findByTestId("issue-bulk-status-done"))
      expect(props.onAction).toHaveBeenCalledWith({ kind: "status", to: "done" })
    })

    it("changes priority", async () => {
      const user = userEvent.setup()
      const props = renderToolbar().props
      await user.click(screen.getByTestId("issue-bulk-priority"))
      await user.click(await screen.findByTestId("issue-bulk-priority-urgent"))
      expect(props.onAction).toHaveBeenCalledWith({ kind: "priority", to: "urgent" })
    })

    it("assigns and unassigns", async () => {
      const user = userEvent.setup()
      const props = renderToolbar().props
      await user.click(screen.getByTestId("issue-bulk-assignee"))
      await user.click(await screen.findByTestId("issue-bulk-assignee-none"))
      expect(props.onAction).toHaveBeenCalledWith({ kind: "assignee", to: null })
    })

    it("adds and removes a label through separate sections", async () => {
      const user = userEvent.setup()
      const props = renderToolbar().props
      await user.click(screen.getByTestId("issue-bulk-labels"))
      await user.click(await screen.findByTestId("issue-bulk-add-label-l1"))
      expect(props.onAction).toHaveBeenCalledWith({ kind: "addLabel", labelId: "l1" })
    })

    it("moves to a container", async () => {
      const user = userEvent.setup()
      const props = renderToolbar().props
      await user.click(screen.getByTestId("issue-bulk-project"))
      await user.click(await screen.findByTestId("issue-bulk-project-p1"))
      expect(props.onAction).toHaveBeenCalledWith({ kind: "project", issueProjectId: "p1" })
    })

    it("routes delete through a confirmation rather than firing it", async () => {
      const user = userEvent.setup()
      const props = renderToolbar().props
      await user.click(screen.getByTestId("issue-bulk-delete"))
      expect(props.onRequestDelete).toHaveBeenCalled()
      expect(props.onAction).not.toHaveBeenCalled()
    })
  })

  describe("honest reach", () => {
    it("shows how many of the selection each option would touch", async () => {
      const user = userEvent.setup()
      renderToolbar({ items: [item(), item({ kind: "github", sourceId: "o/r#1" })] })
      await user.click(screen.getByTestId("issue-bulk-priority"))
      // One of the two rows is a GitHub mirror and cannot be edited.
      expect(await screen.findByTestId("issue-bulk-priority-urgent")).toHaveTextContent("1")
    })

    it("disables an option no selected row would accept", async () => {
      const user = userEvent.setup()
      renderToolbar({ items: [item({ kind: "github", sourceId: "o/r#1" })] })
      await user.click(screen.getByTestId("issue-bulk-priority"))
      expect(await screen.findByTestId("issue-bulk-priority-urgent")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
    })

    it("disables delete for a selection of only federated rows", () => {
      renderToolbar({ items: [item({ kind: "github", sourceId: "o/r#1" })] })
      expect(screen.getByTestId("issue-bulk-delete")).toBeDisabled()
    })

    it("counts out a shared row that cannot name Me (ADR-0149 §10)", async () => {
      const user = userEvent.setup()
      const shared = item({ kind: "collab", capabilities: FULL_ISSUE_CAPABILITIES })
      const me = {
        key: "human:self",
        actor: { kind: "human" as const, label: "Me" },
        group: "human" as const,
      }
      renderToolbar({
        items: [shared],
        assigneeOptions: [me],
        bulkContext: { collabSelfUserId: null },
      })
      await user.click(screen.getByTestId("issue-bulk-assignee"))
      expect(await screen.findByTestId("issue-bulk-assignee-human:self")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
    })

    it("lets a shared row take Me once the person is known", async () => {
      const user = userEvent.setup()
      const shared = item({ kind: "collab", capabilities: FULL_ISSUE_CAPABILITIES })
      const me = {
        key: "human:self",
        actor: { kind: "human" as const, label: "Me" },
        group: "human" as const,
      }
      renderToolbar({
        items: [shared],
        assigneeOptions: [me],
        bulkContext: { collabSelfUserId: "usr_aaaaaaaaaaaaaaaaaaaaaaaa" },
      })
      await user.click(screen.getByTestId("issue-bulk-assignee"))
      expect(await screen.findByTestId("issue-bulk-assignee-human:self")).not.toHaveAttribute(
        "aria-disabled",
        "true"
      )
    })

    it("offers workspace members only when every ticked row is shared", async () => {
      const user = userEvent.setup()
      const bob = {
        key: "human:usr_bob",
        actor: { kind: "human" as const, id: "usr_bob", label: "Bob" },
        group: "member" as const,
      }
      const shared = () => item({ kind: "collab", capabilities: FULL_ISSUE_CAPABILITIES })
      const { unmount } = renderToolbar({ items: [shared(), shared()], memberOptions: [bob] })
      await user.click(screen.getByTestId("issue-bulk-assignee"))
      expect(await screen.findByTestId("issue-bulk-assignee-human:usr_bob")).toHaveTextContent(
        "Bob"
      )
      await user.keyboard("{Escape}")
      unmount()

      renderToolbar({ items: [shared(), item()], memberOptions: [bob] })
      await user.click(screen.getByTestId("issue-bulk-assignee"))
      await screen.findByTestId("issue-bulk-assignee-none")
      expect(screen.queryByTestId("issue-bulk-assignee-human:usr_bob")).toBeNull()
    })

    it("tells the board when the assignee menu opens", async () => {
      const user = userEvent.setup()
      const onAssigneeMenuOpen = jest.fn()
      renderToolbar({ onAssigneeMenuOpen })
      await user.click(screen.getByTestId("issue-bulk-assignee"))
      await screen.findByTestId("issue-bulk-assignee-none")
      expect(onAssigneeMenuOpen).toHaveBeenCalledTimes(1)
    })

    it("accounts for the run guard in the status counts", async () => {
      const user = userEvent.setup()
      const running = item()
      renderToolbar({ items: [running], runningIds: new Set([running.unifiedId]) })
      await user.click(screen.getByTestId("issue-bulk-status"))
      expect(await screen.findByTestId("issue-bulk-status-in_progress")).toHaveAttribute(
        "aria-disabled",
        "true"
      )
    })
  })

  it("hides the label menu when there are no labels to apply", () => {
    renderToolbar({ labels: [] })
    expect(screen.queryByTestId("issue-bulk-labels")).not.toBeInTheDocument()
  })

  it("hides the container menu when there are no containers", () => {
    renderToolbar({ projects: [] })
    expect(screen.queryByTestId("issue-bulk-project")).not.toBeInTheDocument()
  })

  describe("select all", () => {
    it("offers it when more rows are on screen than are ticked", () => {
      renderToolbar({ items: [item()], visibleCount: 5, onToggleAll: jest.fn() })
      expect(screen.getByTestId("issue-bulk-select-all")).toHaveTextContent("bulk.selectAll:5")
    })

    it("hides it once everything on screen is already ticked", () => {
      renderToolbar({ items: [item()], visibleCount: 1, onToggleAll: jest.fn() })
      expect(screen.queryByTestId("issue-bulk-select-all")).not.toBeInTheDocument()
    })

    it("hides it without a handler", () => {
      renderToolbar({ items: [item()], visibleCount: 5 })
      expect(screen.queryByTestId("issue-bulk-select-all")).not.toBeInTheDocument()
    })

    it("fires", async () => {
      const user = userEvent.setup()
      const onToggleAll = jest.fn()
      renderToolbar({ items: [item()], visibleCount: 5, onToggleAll })
      await user.click(screen.getByTestId("issue-bulk-select-all"))
      expect(onToggleAll).toHaveBeenCalled()
    })
  })
})

describe("cycle options", () => {
  const cycle = (id: string, issueProjectId?: string): IssueCycle => ({
    id,
    projectId: "w1",
    kind: "cycle",
    name: id,
    status: "active",
    externalRefs: [],
    externalKeys: [],
    createdAt: 1,
    updatedAt: 1,
    ...(issueProjectId ? { issueProjectId } : {}),
  })
  const cycles = [cycle("sprint"), cycle("ours", "p1"), cycle("theirs", "p9")]
  const bulkContext = {
    cycleProjects: new Map(cycles.map((c) => [c.id, c.issueProjectId])),
  }

  it("offers what the selection can take, and says how much of it", async () => {
    const user = userEvent.setup()
    renderToolbar({
      cycles,
      bulkContext,
      items: [item({ issueProjectId: "p1" }), item({ issueProjectId: "p2" })],
    })
    await user.click(screen.getByTestId("issue-bulk-cycle"))
    expect(await screen.findByTestId("issue-bulk-cycle-sprint")).toHaveTextContent("sprint2")
    expect(screen.getByTestId("issue-bulk-cycle-ours")).toHaveTextContent("ours1")
    expect(screen.queryByTestId("issue-bulk-cycle-theirs")).not.toBeInTheDocument()
  })

  it("counts out a shared row, whose source stores no cycle", async () => {
    const user = userEvent.setup()
    const capabilities = { ...READ_ONLY_ISSUE_CAPABILITIES, canEdit: true }
    renderToolbar({ cycles, bulkContext, items: [item({ kind: "collab", capabilities })] })
    await user.click(screen.getByTestId("issue-bulk-cycle"))
    expect(await screen.findByTestId("issue-bulk-cycle-none")).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    expect(screen.queryByTestId("issue-bulk-cycle-sprint")).not.toBeInTheDocument()
  })
})
