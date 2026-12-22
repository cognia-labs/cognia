/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, vars?: Record<string, unknown>) =>
    `${namespace}.${key}${vars ? `:${Object.values(vars).join(",")}` : ""}`,
}))

jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: () => {
    function IssueDetailPanelStub(props: {
      item: unknown
      onAction?: unknown
      onClose?: () => void
    }) {
      return (
        <div data-testid="issue-detail" data-writable={String("onAction" in props)}>
          <pre>{JSON.stringify(props.item)}</pre>
          <button type="button" onClick={props.onClose}>
            close-detail
          </button>
        </div>
      )
    }
    return IssueDetailPanelStub
  },
}))

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import { replaceCollabIssues } from "@/lib/db/collab-issue-mirror"
import type { CollabIssueMirrorRow } from "@/lib/db/collab-issue-mirror-types"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import { READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"

import {
  SHARED_ISSUES_PAGE,
  SHARED_ISSUES_SHOWN,
  SharedWorkspaceIssues,
} from "./shared-workspace-issues"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function issue(overrides: Partial<CollabIssueMirrorRow> = {}): CollabIssueMirrorRow {
  return {
    id: "iss_0123456789abcdef",
    orgId: "org_a",
    workspaceId: "ws-1",
    issueProjectId: "cont-1",
    title: "Ship it",
    status: "in_progress",
    priority: "high",
    boardOrder: 1,
    createdBy: { kind: "human", id: "usr_a", label: "Ada" },
    createdAt: 1,
    updatedAt: 2,
    fetchedAt: 3,
    ...overrides,
  }
}

describe("SharedWorkspaceIssues (F30)", () => {
  it("lists this org's issues for the workspace, newest first, read-only", async () => {
    await replaceCollabIssues({ orgId: "org_a" }, [
      issue({ id: "iss_old", title: "Older", updatedAt: 5 }),
      issue({ id: "iss_new", title: "Newer", status: "todo", updatedAt: 9 }),
      issue({ id: "iss_elsewhere", workspaceId: "ws-2", title: "Other workspace" }),
    ])
    // The same workspace id in another org is another workspace (F25).
    await replaceCollabIssues({ orgId: "org_b" }, [
      issue({ id: "iss_b", orgId: "org_b", title: "Other org" }),
    ])
    render(<SharedWorkspaceIssues orgId="org_a" workspaceId="ws-1" />)

    const list = await screen.findByTestId("shared-workspace-issues")
    const rows = within(list).getAllByRole("listitem")
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "shared-workspace-issue-iss_new",
      "shared-workspace-issue-iss_old",
    ])
    expect(rows[0]).toHaveTextContent("Newer")
    expect(rows[0]).toHaveTextContent("issues.status.todo")
    expect(within(list).queryByRole("link")).toBeNull()
  })

  it("keeps a stable order for simultaneous updates even when the preview cuts through a tie", async () => {
    await replaceCollabIssues(
      { orgId: "org_a" },
      Array.from({ length: 25 }, (_, i) => issue({ id: `iss_${100 - i}`, updatedAt: 5 }))
    )
    render(<SharedWorkspaceIssues orgId="org_a" workspaceId="ws-1" />)
    const list = await screen.findByTestId("shared-workspace-issues")
    const rows = within(list).getAllByRole("listitem")
    expect(rows[0]).toHaveAttribute("data-testid", "shared-workspace-issue-iss_100")
    expect(rows.at(-1)).toHaveAttribute("data-testid", "shared-workspace-issue-iss_94")
    expect(screen.getByTestId("shared-workspace-issues-more")).toHaveTextContent("issuesMore:5")
  })

  it("says so when there are none", async () => {
    render(<SharedWorkspaceIssues orgId="org_a" workspaceId="ws-1" />)
    expect(await screen.findByTestId("shared-workspace-issues-empty")).toBeInTheDocument()
  })

  it("counts what it does not show", async () => {
    await replaceCollabIssues(
      { orgId: "org_a" },
      Array.from({ length: SHARED_ISSUES_SHOWN + 3 }, (_, index) =>
        issue({ id: `iss_${index}`, updatedAt: index })
      )
    )
    render(<SharedWorkspaceIssues orgId="org_a" workspaceId="ws-1" />)
    expect(await screen.findByTestId("shared-workspace-issues-more")).toHaveTextContent(
      "workspace.shared.issuesMore:3"
    )
    expect(
      within(screen.getByTestId("shared-workspace-issues")).getAllByRole("listitem")
    ).toHaveLength(SHARED_ISSUES_SHOWN)
  })

  it("reaches every issue, a page at a time (G02)", async () => {
    const total = SHARED_ISSUES_SHOWN + SHARED_ISSUES_PAGE + 5
    await replaceCollabIssues(
      { orgId: "org_a" },
      Array.from({ length: total }, (_, index) => issue({ id: `iss_${index}`, updatedAt: index }))
    )
    render(<SharedWorkspaceIssues orgId="org_a" workspaceId="ws-1" />)
    const rows = () =>
      within(screen.getByTestId("shared-workspace-issues")).getAllByRole("listitem").length
    fireEvent.click(await screen.findByTestId("shared-workspace-issues-more"))
    // The rows already shown stay while the longer page is read.
    expect(rows()).toBe(SHARED_ISSUES_SHOWN)
    await waitFor(() => expect(rows()).toBe(SHARED_ISSUES_SHOWN + SHARED_ISSUES_PAGE))
    fireEvent.click(screen.getByTestId("shared-workspace-issues-more"))
    await waitFor(() => expect(rows()).toBe(total))
    expect(screen.queryByTestId("shared-workspace-issues-more")).toBeNull()
  })

  it("opens an issue read-only, and closes it when it is no longer shared (G02)", async () => {
    await replaceCollabIssues({ orgId: "org_a" }, [
      // Writable on the board: this view must not offer that.
      issue({ id: "iss_1", title: "Ship it", body: "Before Friday", revision: 4 }),
    ])
    render(<SharedWorkspaceIssues orgId="org_a" workspaceId="ws-1" />)
    fireEvent.click(
      within(await screen.findByTestId("shared-workspace-issue-iss_1")).getByRole("button")
    )
    const detail = await screen.findByTestId("issue-detail")
    expect(detail).toHaveAttribute("data-writable", "false")
    expect(JSON.parse(detail.querySelector("pre")!.textContent!)).toMatchObject({
      sourceId: "iss_1",
      description: "Before Friday",
      capabilities: READ_ONLY_ISSUE_CAPABILITIES,
    })
    fireEvent.click(screen.getByText("close-detail"))
    await waitFor(() => expect(screen.queryByTestId("issue-detail")).toBeNull())

    fireEvent.click(within(screen.getByTestId("shared-workspace-issue-iss_1")).getByRole("button"))
    await screen.findByTestId("issue-detail")
    await act(async () => {
      await replaceCollabIssues({ orgId: "org_a" }, [])
    })
    await waitFor(() => expect(screen.queryByTestId("issue-detail")).toBeNull())
  })
})
