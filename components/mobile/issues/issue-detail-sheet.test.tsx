/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
  useFormatter: () => ({ dateTime: (at: number) => String(at) }),
}))

let eventsResult: unknown[] = []
let runsResult: unknown[] = []
let issueResult: unknown
jest.mock("@/hooks/data/use-dexie-first-query", () => ({
  useDexieFirstQuery: ({ query }: { query: () => Promise<unknown> }) => ({
    data: String(query).includes("listIssueRuns")
      ? runsResult
      : String(query).includes("getIssue")
        ? issueResult
        : eventsResult,
    isSyncing: false,
    lastSyncedAt: null,
    error: null,
  }),
}))
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))
jest.mock("@/lib/db/issue-events", () => ({ listIssueEvents: jest.fn() }))
jest.mock("@/lib/db/issue-runs", () => ({ listIssueRuns: jest.fn() }))
jest.mock("@/lib/db/issues", () => ({ getIssue: jest.fn() }))
jest.mock("@/components/issues/runs/issue-run-result", () => ({
  IssueRunResult: ({ issue, runs }: { issue: { id: string }; runs: unknown[] }) => (
    <div data-testid="run-result">
      {issue.id}:{runs.length}
    </div>
  ),
}))
let actionsMountCount = 0
jest.mock("./issue-mobile-actions", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    IssueMobileActions: ({ item }: { item: { sourceId: string } }) => {
      const [mountId] = React.useState(() => ++actionsMountCount)
      return (
        <div data-testid="actions-stub" data-mount-id={mountId}>
          {item.sourceId}
        </div>
      )
    },
  }
})

import { fireEvent, render, screen } from "@testing-library/react"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import { FULL_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import type { LabelRow } from "@/types/labels"
import { IssueDetailSheet } from "./issue-detail-sheet"

const label: LabelRow = {
  id: "l1",
  scope: "issue",
  name: "bug",
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
}

function item(over: Partial<UnifiedIssueItem> = {}): UnifiedIssueItem {
  return {
    unifiedId: "local:i1",
    kind: "local",
    sourceId: "i1",
    identifier: "MERC-1",
    title: "Ship the board",
    status: "in_progress",
    statusCategory: statusCategoryOf("in_progress"),
    priority: "urgent",
    labelIds: [],
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    origin: { deepLinkHref: "/issues" },
    capabilities: FULL_ISSUE_CAPABILITIES,
    ...over,
  }
}

function renderSheet(over: Partial<React.ComponentProps<typeof IssueDetailSheet>> = {}) {
  const props: React.ComponentProps<typeof IssueDetailSheet> = {
    item: item(),
    onOpenChange: jest.fn(),
    labelsById: new Map([["l1", label]]),
    projectNamesById: new Map([["p1", "Mercury"]]),
    ...over,
  }
  return { props, ...render(<IssueDetailSheet {...props} />) }
}

describe("IssueDetailSheet", () => {
  it("stays shut without an item", () => {
    renderSheet({ item: null })
    expect(screen.queryByTestId("issues-mobile-detail")).not.toBeInTheDocument()
  })

  it("shows the identifier, title and localized properties", () => {
    renderSheet()
    expect(screen.getByText("MERC-1")).toBeInTheDocument()
    expect(screen.getByText("Ship the board")).toBeInTheDocument()
    expect(screen.getByTestId("issues-mobile-detail")).toHaveTextContent("status.in_progress")
    expect(screen.getByTestId("issues-mobile-detail")).toHaveTextContent("priority.urgent")
  })

  it("prints a sub-issue's stage, and nothing for an unstaged or top-level one", () => {
    const { unmount } = renderSheet({ item: item({ parentId: "p9", stage: 2 }) })
    expect(screen.getByTestId("issues-mobile-detail-stage")).toHaveTextContent(
      "planning.stageLabel:2"
    )
    unmount()
    renderSheet({ item: item({ parentId: "p9" }) })
    expect(screen.queryByTestId("issues-mobile-detail-stage")).not.toBeInTheDocument()
  })

  it("names an unassigned issue explicitly", () => {
    renderSheet()
    expect(screen.getByTestId("issues-mobile-detail-assignee-none")).toHaveTextContent(
      "actor.unassigned"
    )
  })

  it("resolves the container name", () => {
    renderSheet({ item: item({ issueProjectId: "p1" }) })
    expect(screen.getByTestId("issues-mobile-detail")).toHaveTextContent("Mercury")
  })

  it("resolves labels through the catalogue", () => {
    renderSheet({ item: item({ labelIds: ["l1"] }) })
    expect(screen.getByText("bug")).toBeInTheDocument()
  })

  it("omits the description section when there is none", () => {
    renderSheet()
    expect(screen.queryByText("detail.description")).not.toBeInTheDocument()
  })

  it("renders a description when there is one", () => {
    renderSheet({ item: item({ description: "Because reasons" }) })
    expect(screen.getByText("Because reasons")).toBeInTheDocument()
  })

  it("mounts the phone's write block for a local issue", () => {
    renderSheet()
    expect(screen.getByTestId("actions-stub")).toHaveTextContent("i1")
    expect(screen.queryByText("detail.mobileReadOnly")).not.toBeInTheDocument()
  })

  it("shows the result of the issue it has open, and of no other", () => {
    runsResult = [{ id: "r1", status: "succeeded", artifacts: [], by: { kind: "human" } }]
    issueResult = { id: "i1" }
    const { unmount } = renderSheet()
    expect(screen.getByTestId("run-result")).toHaveTextContent("i1:1")
    unmount()
    // The row of the issue that was open before, until this one's is read.
    issueResult = { id: "i0" }
    renderSheet()
    expect(screen.queryByTestId("run-result")).not.toBeInTheDocument()
    runsResult = []
    issueResult = undefined
  })

  it("links back to the conversation an issue was filed from", () => {
    renderSheet({
      item: item({ filedFrom: { kind: "chat", sessionId: "ses_a", messageId: "msg_1" } }),
    })
    expect(screen.getByTestId("issues-mobile-detail-conversation")).toHaveAttribute(
      "href",
      "/?session=ses_a&message=msg_1"
    )
  })

  it("keeps a federated row read-only and says so", () => {
    renderSheet({ item: item({ kind: "github", unifiedId: "github:1", sourceId: "1" }) })
    expect(screen.getByText("detail.mobileReadOnly")).toBeInTheDocument()
    expect(screen.queryByTestId("actions-stub")).not.toBeInTheDocument()
  })

  it("reports a close", () => {
    const { props } = renderSheet()
    fireEvent.keyDown(document.body, { key: "Escape" })
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
  })

  describe("activity trail and runs", () => {
    beforeEach(() => {
      eventsResult = []
      runsResult = []
    })

    it("renders the dispatch history the phone could not see before", () => {
      runsResult = [
        {
          id: "r1",
          issueId: "i1",
          adapterId: "agent-task",
          status: "failed",
          summary: "half the tests",
          error: "boom",
          verdict: { outcome: "rework", by: { kind: "human" }, at: 5, reason: "Add the rest" },
        },
      ]
      renderSheet()
      expect(screen.getByTestId("result-verdict-rework")).toHaveTextContent("Add the rest")
      expect(screen.getByTestId("issues-mobile-detail-runs")).toBeInTheDocument()
      expect(screen.getByTestId("issues-mobile-run-failed")).toBeInTheDocument()
      expect(screen.getByText("run.status.failed")).toBeInTheDocument()
      expect(screen.getByText("run.adapter.agent-task.name")).toBeInTheDocument()
      expect(screen.getByText("boom")).toBeInTheDocument()
    })

    it("renders the merged activity and comment timeline", () => {
      eventsResult = [
        {
          id: "e1",
          issueId: "i1",
          kind: "status_changed",
          ts: 2,
          payload: { kind: "status_changed", from: "todo", to: "in_progress" },
        },
        {
          id: "e2",
          issueId: "i1",
          kind: "commented",
          ts: 1,
          payload: { kind: "commented", body: "looks right to me" },
        },
      ]
      renderSheet()
      expect(screen.getByTestId("issues-mobile-detail-activity")).toBeInTheDocument()
      // The values go through the shared formatter, so the enum halves come
      // back localized rather than as raw `todo` / `in_progress`.
      expect(
        screen.getByText("activity.status_changed:status.todo,status.in_progress")
      ).toBeInTheDocument()
      expect(screen.getByText("looks right to me")).toBeInTheDocument()
    })

    it("asks for neither on a federated row, which keeps its history elsewhere", () => {
      // A GitHub or agent-board row has no trail in our tables. Rendering an
      // empty one would claim nothing ever happened to it.
      eventsResult = [{ id: "e1", issueId: "gh", kind: "created", ts: 1, payload: {} }]
      runsResult = [{ id: "r1", issueId: "gh", adapterId: "agent-task", status: "succeeded" }]
      renderSheet({ item: item({ kind: "github", sourceId: "owner/repo#1" }) })
      expect(screen.queryByTestId("issues-mobile-detail-activity")).not.toBeInTheDocument()
      expect(screen.queryByTestId("issues-mobile-detail-runs")).not.toBeInTheDocument()
    })

    it("shows neither section when the issue has no history", () => {
      renderSheet()
      expect(screen.queryByTestId("issues-mobile-detail-activity")).not.toBeInTheDocument()
      expect(screen.queryByTestId("issues-mobile-detail-runs")).not.toBeInTheDocument()
    })
  })

  it("remounts mobile actions when switching directly to another issue", () => {
    actionsMountCount = 0
    const { rerender } = render(
      <IssueDetailSheet
        item={item({ unifiedId: "local:i1", sourceId: "i1" })}
        onOpenChange={() => {}}
        labelsById={new Map()}
        projectNamesById={new Map()}
      />
    )
    const firstMount = screen.getByTestId("actions-stub").getAttribute("data-mount-id")
    expect(firstMount).toBe("1")

    rerender(
      <IssueDetailSheet
        item={item({ unifiedId: "local:i2", sourceId: "i2", identifier: "MERC-2" })}
        onOpenChange={() => {}}
        labelsById={new Map()}
        projectNamesById={new Map()}
      />
    )
    expect(screen.getByTestId("actions-stub")).toHaveTextContent("i2")
    expect(screen.getByTestId("actions-stub").getAttribute("data-mount-id")).toBe("2")
  })
})
