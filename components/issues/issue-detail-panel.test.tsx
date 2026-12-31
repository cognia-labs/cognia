import type { IssueRun } from "@cognia/plugin-contract/types/issues/index"
/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, string>) =>
    vars && Object.keys(vars).length > 0
      ? `${key}:${Object.values(vars)
          .filter((v) => v !== "")
          .join(",")}`
      : key,
  useFormatter: () => ({ list: (items: string[]) => items.join(", ") }),
}))

const mockMentionCandidates = jest.fn<
  readonly { userId: string; displayName: string }[],
  [{ orgId: string; workspaceId: string } | null]
>(() => [])
jest.mock("@/hooks/collab/use-collab-mention-candidates", () => ({
  useCollabMentionCandidates: (scope: { orgId: string; workspaceId: string } | null) =>
    mockMentionCandidates(scope),
}))

const mockSharedEvents = jest.fn()
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: async () => ({
    orgId: "org-1",
    client: { listEvents: mockSharedEvents },
  }),
}))

const mockListIssueEvents = jest.fn()
jest.mock("@/lib/db/issue-events", () => ({
  listIssueEvents: (...args: unknown[]) => mockListIssueEvents(...args),
}))

// The dialog has its own suite; here it only needs to reveal what it was
// pointed at, so a mis-parsed target cannot pass unnoticed.
jest.mock("./github-writeback-dialog", () => ({
  GithubWritebackDialog: ({
    kind,
    target,
  }: {
    kind: string
    target: { repoFullName: string; number: number }
  }) => (
    <div data-testid="github-writeback-dialog">
      {kind} {target.repoFullName}#{target.number}
    </div>
  ),
}))

let liveValue: unknown = []
let runsValue: unknown[] = []
let mockRunEpoch = 0
let mockRunIssueId = "i1"
let collabWorkspaceValue: { id: string; orgId: string } | undefined
let localIssueValue: unknown
let collabIssueValue: { orgId: string; workspaceId: string } | undefined
jest.mock("@/hooks/data", () => ({
  // Several live queries share the hook: the activity trail, the run history,
  // the collab workspace and the stored issue row.
  useClientLiveQuery: (fn: () => unknown) =>
    fn.toString().includes("getCollabIssue")
      ? collabIssueValue
      : fn.toString().includes("listIssueRuns")
        ? { epoch: mockRunEpoch, issueId: mockRunIssueId, rows: runsValue }
        : fn.toString().includes("getCollabWorkspace")
          ? collabWorkspaceValue
          : fn.toString().includes("getIssue")
            ? localIssueValue
            : liveValue,
}))
let mockPublishTargets: unknown[] = []
jest.mock("@/lib/issues/publish", () => ({
  listPublishTargets: () => mockPublishTargets,
}))
jest.mock("./publish-issue-dialog", () => ({
  PublishIssueDialog: (props: { targets: unknown[]; issue: { id: string } }) => (
    <div data-testid="publish-dialog-stub">
      {props.issue.id}:{props.targets.length}
    </div>
  ),
}))
const runResultMock = jest.fn((_props: unknown) => <div data-testid="run-result-stub" />)
jest.mock("./runs/issue-run-result", () => ({
  IssueRunResult: (props: unknown) => runResultMock(props),
}))
jest.mock("./github-comments-section", () => ({
  GithubCommentsSection: (props: { target: { repoFullName: string; number: number } }) => (
    <div data-testid="github-comments-stub">
      {props.target.repoFullName}#{props.target.number}
    </div>
  ),
}))
jest.mock("@/lib/db/issue-runs", () => ({
  listIssueRuns: jest.fn(),
  isUnboundIssueRun: jest.requireActual("@/lib/db/issue-runs").isUnboundIssueRun,
}))
jest.mock("@/lib/db/collab-workspace-mirror", () => ({ getCollabWorkspace: jest.fn() }))
jest.mock("@/hooks/collab/use-current-collab-org", () => ({ useCurrentCollabOrgId: () => "org_1" }))
const mockPublishRun = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/collab/publish", () => ({
  publishRunToCollab: (...args: unknown[]) => mockPublishRun(...args),
}))

// Pro IDE binding + transport — the "open in Pro IDE" affordance reads the
// bound root after mount and drives code-server directly.
let mockProIdeRoot: string | null = "/repo"
jest.mock("@/lib/codeserver/pane-manager", () => ({
  getActiveProIdeRoot: () => mockProIdeRoot,
}))
const mockDriveOpen = jest.fn().mockResolvedValue(undefined)
const mockOpenFile = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/codeserver/client", () => ({
  codeServerClient: {
    driveOpen: (...a: unknown[]) => mockDriveOpen(...a),
    openFile: (...a: unknown[]) => mockOpenFile(...a),
  },
}))

jest.mock("@/lib/db/issues", () => ({
  getIssue: jest.fn(),
}))
const mockCancelIssueRun = jest.fn()
const mockTakeOverIssueRun = jest.fn()
const mockRunSessionIds = jest.fn(async (_run: unknown): Promise<string[]> => ["s1"])
jest.mock("@/lib/issues/run/registry", () => ({
  issueRunStopKey: jest.requireActual("@/lib/db/issue-runs").issueRunStopKey,
  cancelIssueRun: (...a: unknown[]) => mockCancelIssueRun(...a),
  takeOverUnconfirmedIssueRun: (...a: unknown[]) => mockTakeOverIssueRun(...a),
  canSteerIssueRun: async (run: unknown) => (await mockRunSessionIds(run)).length > 0,
  issueRunSessionIds: (run: unknown) => mockRunSessionIds(run),
  steerIssueRun: async () => true,
}))
const mockToastSuccess = jest.fn()
const mockToastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => mockToastSuccess(...a),
    error: (...a: unknown[]) => mockToastError(...a),
  },
}))

// The picker and the run dialog have their own suites; stubs expose their props.
let pickerProps: { value: unknown; onChange: (actor: unknown) => void } | null = null
jest.mock("./assignee-picker", () => ({
  ...jest.requireActual("./assignee-picker"),
  AssigneePicker: (props: { value: unknown; onChange: (actor: unknown) => void }) => {
    pickerProps = props
    return <div data-testid="assignee-picker-stub" />
  },
}))
jest.mock("./run-issue-dialog", () => ({
  RunIssueDialog: (props: {
    open: boolean
    issueId: string
    onOpenChange: (o: boolean) => void
  }) =>
    props.open ? (
      <div data-testid="run-dialog-stub">
        {props.issueId}
        <button data-testid="run-dialog-close" onClick={() => props.onOpenChange(false)} />
      </div>
    ) : null,
}))

const mockSlot = jest.fn()
jest.mock("@/components/plugins/plugin-extension-slot", () => ({
  PluginExtensionSlot: (props: { point: string; context?: Record<string, unknown> }) => {
    mockSlot(props)
    return <div data-testid={`plugin-slot-${props.point}`} />
  },
}))

import userEvent from "@testing-library/user-event"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { IssueProject } from "@cognia/plugin-contract/types/issues/index"
import type { LabelRow } from "@/types/labels"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import { FULL_ISSUE_CAPABILITIES, READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { requestCollabRefresh } from "@/lib/collab/refresh-scheduler"
import { IssueDetailPanel } from "./issue-detail-panel"
import { __resetCommentDraftsForTesting } from "./issue-comment-composer"

function item(over: Partial<UnifiedIssueItem> = {}): UnifiedIssueItem {
  const kind = over.kind ?? "local"
  return {
    unifiedId: `${kind}:i1`,
    kind,
    sourceId: "i1",
    identifier: "MERC-1",
    title: "Ship the board",
    status: "todo",
    statusCategory: statusCategoryOf("todo"),
    priority: "high",
    labelIds: [],
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    origin: { deepLinkHref: "https://github.test/o/r/issues/7" },
    capabilities: kind === "local" ? FULL_ISSUE_CAPABILITIES : READ_ONLY_ISSUE_CAPABILITIES,
    ...over,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  liveValue = []
  runsValue = []
  mockRunEpoch = 0
  mockRunIssueId = "i1"
  collabWorkspaceValue = undefined
  collabIssueValue = undefined
  mockSharedEvents.mockReset().mockResolvedValue([])
  mockMentionCandidates.mockReset()
  mockMentionCandidates.mockReturnValue([])
  mockPublishRun.mockClear()
  pickerProps = null
  mockCancelIssueRun.mockResolvedValue(undefined)
})

describe("IssueDetailPanel", () => {
  it("renders the identifier, title and core properties", () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByText("MERC-1")).toBeInTheDocument()
    expect(screen.getByText("Ship the board")).toBeInTheDocument()
    expect(screen.getByText("status.todo")).toBeInTheDocument()
    expect(screen.getByText("priority.high")).toBeInTheDocument()
  })

  it("gives plugins a band under the triage row with the issue's ids and labels", () => {
    render(<IssueDetailPanel item={item({ status: "in_review" })} />)
    expect(screen.getByTestId("plugin-slot-issue.detail.panel")).toBeInTheDocument()
    expect(mockSlot).toHaveBeenCalledWith(
      expect.objectContaining({
        point: "issue.detail.panel",
        context: { issueId: "i1", source: "local", identifier: "MERC-1", status: "in_review" },
      })
    )
  })

  it("links back to the conversation a local issue was filed from", () => {
    render(
      <IssueDetailPanel
        item={item({ filedFrom: { kind: "chat", sessionId: "ses_a", messageId: "msg_1" } })}
      />
    )
    expect(screen.getByTestId("issue-detail-open-conversation")).toHaveAttribute(
      "href",
      "/?session=ses_a&message=msg_1"
    )
    render(<IssueDetailPanel item={item({ filedFrom: { kind: "browser", sourceHost: "x" } })} />)
    expect(screen.getAllByTestId("issue-detail-open-conversation")).toHaveLength(1)
  })

  it("marks an unassigned federated issue explicitly (read-only rows keep the text)", () => {
    render(<IssueDetailPanel item={item({ kind: "github" })} />)
    expect(screen.getByTestId("issue-detail-assignee-none")).toHaveTextContent("actor.unassigned")
  })

  it("prefers the assignee's cached label on a read-only row", () => {
    render(
      <IssueDetailPanel
        item={item({ kind: "github", assignee: { kind: "team", id: "t1", label: "Falcon" } })}
      />
    )
    expect(screen.getByTestId("issue-detail-assignee-team:t1")).toHaveTextContent("Falcon")
  })

  it("lets a local issue be (re)assigned through the picker, via the caller's gate", () => {
    const onAction = jest.fn()
    render(
      <IssueDetailPanel
        item={item({ assignee: { kind: "agent", id: "c1" } })}
        onAction={onAction}
      />
    )
    expect(screen.getByTestId("assignee-picker-stub")).toBeInTheDocument()
    expect(pickerProps!.value).toEqual({ kind: "agent", id: "c1" })
    pickerProps!.onChange({ kind: "team", id: "t1", label: "Squad" })
    expect(onAction).toHaveBeenCalledWith({
      kind: "assignee",
      to: { kind: "team", id: "t1", label: "Squad" },
    })
    pickerProps!.onChange(null)
    expect(onAction).toHaveBeenLastCalledWith({ kind: "assignee", to: null })
  })

  it("offers no assignee picker or composer without a caller to route the write", () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("assignee-picker-stub")).not.toBeInTheDocument()
    expect(screen.queryByTestId("issue-comment-composer")).not.toBeInTheDocument()
  })

  it("offers Run on a local issue and opens the run dialog", async () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByTestId("issue-detail-runs")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("issue-run-trigger"))
    expect(await screen.findByTestId("run-dialog-stub")).toHaveTextContent("i1")
    fireEvent.click(screen.getByTestId("run-dialog-close"))
    await waitFor(() => expect(screen.queryByTestId("run-dialog-stub")).not.toBeInTheDocument())
  })

  it("greys Run out on finished issues and hides it on federated rows", () => {
    const { unmount } = render(
      <IssueDetailPanel item={item({ status: "done", statusCategory: "completed" })} />
    )
    expect(screen.getByTestId("issue-run-trigger")).toBeDisabled()
    unmount()
    render(<IssueDetailPanel item={item({ kind: "github" })} />)
    expect(screen.queryByTestId("issue-detail-runs")).not.toBeInTheDocument()
  })

  it("lists run history with artifacts and cancels the active run", async () => {
    runsValue = [
      {
        id: "run-2",
        issueId: "i1",
        adapterId: "agent-team",
        kind: "agent-team",
        status: "running",
        artifacts: [],
      },
      {
        id: "run-1",
        issueId: "i1",
        adapterId: "agent-task",
        kind: "agent-task",
        status: "failed",
        error: "boom",
        summary: "did some",
        artifacts: [
          { label: "PR #1", href: "https://gh/pr/1" },
          { label: "Session", href: "/?session=s" },
        ],
      },
    ]
    render(<IssueDetailPanel item={item({ status: "in_progress", statusCategory: "started" })} />)
    expect(screen.getByTestId("issue-run-running")).toHaveTextContent("run.adapter.agent-team.name")
    expect(screen.getByTestId("issue-run-failed")).toHaveTextContent("boom")
    expect(screen.getByTestId("issue-run-failed")).toHaveTextContent("did some")
    const links = screen.getAllByTestId("issue-run-artifact")
    expect(links[0]).toHaveAttribute("target", "_blank")
    expect(links[1]).not.toHaveAttribute("target")
    expect(screen.getByText("run.activeHint")).toBeInTheDocument()
    expect(screen.queryByTestId("issue-run-trigger")).not.toBeInTheDocument()
    // Only the active run is offered for steering.
    expect(await screen.findByTestId("issue-run-steer")).toBeInTheDocument()
    expect(mockRunSessionIds).toHaveBeenCalledWith(expect.objectContaining({ id: "run-2" }))
    mockCancelIssueRun.mockResolvedValueOnce({ id: "run-2", status: "cancelled" })
    fireEvent.click(screen.getByTestId("issue-run-cancel"))
    await waitFor(() => expect(mockCancelIssueRun).toHaveBeenCalledWith("run-2"))
    expect(mockToastSuccess).toHaveBeenCalledWith("run.cancelled")
    mockCancelIssueRun.mockRejectedValueOnce(new Error("cannot"))
    fireEvent.click(screen.getByTestId("issue-run-cancel"))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("cannot"))
  })

  it("offers explicit human force-release when an active run has stopUnconfirmed (P1-03)", async () => {
    mockTakeOverIssueRun.mockResolvedValueOnce({ id: "run-stuck", status: "cancelled" })
    runsValue = [
      {
        id: "run-stuck",
        issueId: "i1",
        projectId: "w1",
        adapterId: "agent-task",
        kind: "agent-task",
        targetId: "t1",
        status: "running",
        by: { kind: "human" },
        startedAt: 1,
        updatedAt: 2,
        artifacts: [],
        error: "engine status unavailable",
        stopUnconfirmed: { at: 2, reason: "engine status unavailable", failedPolls: 3 },
      },
    ]
    render(<IssueDetailPanel item={item({ status: "in_progress", statusCategory: "started" })} />)
    expect(screen.getByTestId("issue-run-stop-unconfirmed")).toHaveTextContent(
      "run.stopUnconfirmedTitle"
    )
    const confirm = screen.getByTestId("issue-run-takeover-confirm")
    expect(confirm).toBeDisabled()
    fireEvent.change(screen.getByTestId("issue-run-takeover-reason"), {
      target: { value: "Process killed manually" },
    })
    expect(confirm).not.toBeDisabled()
    fireEvent.click(confirm)
    await waitFor(() =>
      expect(mockTakeOverIssueRun).toHaveBeenCalledWith("run-stuck", {
        by: { kind: "human" },
        reason: "Process killed manually",
        expectedStopKey: JSON.stringify(["run-stuck", "t1", "2"]),
      })
    )
    expect(mockToastSuccess).toHaveBeenCalledWith("run.takenOver")
  })

  function pendingRun(id: string, targetId = "") {
    return {
      id,
      issueId: "i1",
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      targetId,
      status: "queued",
      by: { kind: "human" },
      startedAt: 1,
      updatedAt: 2,
      artifacts: [],
      stopUnconfirmed: { at: 2, reason: "dispatch unconfirmed" },
    }
  }

  it.each(["new-run", "bound-target"])(
    "T005 requires a fresh takeover reason for %s",
    async (change) => {
      runsValue = [pendingRun("a")]
      const view = render(<IssueDetailPanel item={item()} />)
      const reason = () => screen.getByRole("textbox", { name: "run.takeoverReasonLabel" })
      const confirm = () => screen.getByRole("button", { name: "run.forceRelease" })
      const guidance = () => screen.findByRole("textbox", { name: "run.steerLabel" })
      fireEvent.change(await guidance(), { target: { value: "Only for run A" } })
      fireEvent.change(reason(), { target: { value: "Verified A stopped" } })
      expect(confirm()).toBeEnabled()
      runsValue = [change === "new-run" ? pendingRun("b") : pendingRun("a", "engine-accepted")]
      view.rerender(<IssueDetailPanel item={item()} />)
      expect(await guidance()).toHaveValue("")
      expect(reason()).toHaveValue("")
      expect(confirm()).toBeDisabled()
    }
  )

  it("T005 keeps the reason through retries but rejects a new interruption between renders", async () => {
    const run = pendingRun("a", "engine")
    const current = item()
    function stopped(id: string, at: number) {
      return { ...run, stopUnconfirmed: { ...run.stopUnconfirmed, id, at } }
    }
    runsValue = [stopped("first", 2)]
    const view = render(<IssueDetailPanel item={current} />)
    const reason = () => screen.getByRole("textbox", { name: "run.takeoverReasonLabel" })
    fireEvent.change(reason(), { target: { value: "Checked the first interruption" } })
    runsValue = [stopped("first", 3)]
    view.rerender(<IssueDetailPanel item={current} />)
    expect(reason()).toHaveValue("Checked the first interruption")
    runsValue = [stopped("second", 3)]
    view.rerender(<IssueDetailPanel item={current} />)
    await screen.findByRole("textbox", { name: "run.steerLabel" })
    expect(reason()).toHaveValue("")
    expect(screen.getByRole("button", { name: "run.forceRelease" })).toBeDisabled()
  })

  it("T005 resets takeover after recovery and keeps the same run's guidance draft", async () => {
    const first = pendingRun("a", "engine")
    const current = item()
    runsValue = [first]
    const view = render(<IssueDetailPanel item={current} />)
    const guidance = () => screen.findByRole("textbox", { name: "run.steerLabel" })
    const reason = () => screen.getByRole("textbox", { name: "run.takeoverReasonLabel" })
    fireEvent.change(await guidance(), { target: { value: "Continue on A" } })
    fireEvent.change(reason(), { target: { value: "Checked the first interruption" } })
    runsValue = [{ ...first, stopUnconfirmed: undefined }]
    view.rerender(<IssueDetailPanel item={current} />)
    expect(screen.queryByRole("button", { name: "run.forceRelease" })).toBeNull()
    runsValue = [{ ...first, stopUnconfirmed: { ...first.stopUnconfirmed, at: 5 } }]
    view.rerender(<IssueDetailPanel item={current} />)
    expect(await guidance()).toHaveValue("Continue on A")
    expect(reason()).toHaveValue("")
    expect(screen.getByRole("button", { name: "run.forceRelease" })).toBeDisabled()
  })

  it.each(["epoch", "issue"])("T005 suppresses stale controls from the previous %s", (change) => {
    runsValue = [pendingRun("a")]
    const view = render(<IssueDetailPanel item={item()} />)
    expect(screen.getByRole("button", { name: "run.forceRelease" })).toBeDisabled()
    if (change === "epoch") mockRunEpoch = -1
    else mockRunIssueId = "previous"
    view.rerender(<IssueDetailPanel item={item()} />)
    expect(screen.queryByRole("button", { name: "run.forceRelease" })).toBeNull()
    expect(screen.queryByTestId("issue-run-cancel")).toBeNull()
    expect(screen.getByTestId("issue-run-trigger")).toBeDisabled()
  })

  it.each(["takeover", "cancel"])(
    "T005 does not report %s when the run already ended",
    async (action) => {
      runsValue = [pendingRun("a")]
      mockTakeOverIssueRun.mockResolvedValue(undefined)
      mockCancelIssueRun.mockResolvedValue(undefined)
      render(<IssueDetailPanel item={item()} />)
      if (action === "takeover") {
        fireEvent.change(screen.getByRole("textbox", { name: "run.takeoverReasonLabel" }), {
          target: { value: "Stopped" },
        })
        fireEvent.click(screen.getByRole("button", { name: "run.forceRelease" }))
      } else fireEvent.click(screen.getByTestId("issue-run-cancel"))
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("run.actionChanged"))
      expect(mockToastSuccess).not.toHaveBeenCalled()
    }
  )

  it("says a cancel is waiting for the engine while the run's dispatch is still in flight", async () => {
    const claim = {
      id: "run-new",
      issueId: "i1",
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      targetId: "",
      status: "queued",
      by: { kind: "human" },
      startedAt: 1,
      updatedAt: 2,
      artifacts: [],
      stopUnconfirmed: {
        at: 2,
        reason: "cancel requested while its engine was accepting the run",
        stopRequested: { dispatchRefused: true },
      },
    }
    runsValue = [claim]
    mockCancelIssueRun.mockResolvedValueOnce(claim)
    render(<IssueDetailPanel item={item({ status: "todo", statusCategory: "unstarted" })} />)
    const box = screen.getByTestId("issue-run-stop-unconfirmed")
    expect(box).toHaveTextContent("run.cancelAwaitingEngineTitle")
    expect(box).toHaveTextContent("run.cancelAwaitingEngineHint")
    expect(box).not.toHaveTextContent("run.stopUnconfirmedTitle")
    fireEvent.click(screen.getByTestId("issue-run-cancel"))
    await waitFor(() => expect(mockCancelIssueRun).toHaveBeenCalledWith("run-new"))
    expect(mockToastSuccess).toHaveBeenCalledWith("run.cancelRequested")
    expect(mockToastSuccess).not.toHaveBeenCalledWith("run.cancelled")
  })

  it("renders manual takeover reason under run_cancelled in the activity trail (R1-L1)", () => {
    liveValue = [
      {
        id: "ev-takeover",
        issueId: "i1",
        kind: "run_cancelled",
        ts: 100,
        payload: {
          kind: "run_cancelled",
          runId: "run-stuck",
          adapterId: "agent-task",
          takeover: true,
          reason: "Manual takeover: Process killed manually",
          by: { kind: "human", label: "Operator" },
        },
      },
    ]
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByTestId("activity-takeover-ev-takeover")).toHaveTextContent(
      "Manual takeover: Process killed manually"
    )
  })

  it("opens the same run the board and the run page show", () => {
    const row = (id: string, executionRunId?: string) =>
      ({
        id,
        issueId: "i1",
        projectId: "workspace-1",
        adapterId: "agent-task",
        kind: "agent-task",
        targetId: `task-${id}`,
        status: "running",
        by: { kind: "human" },
        startedAt: 1,
        updatedAt: 2,
        artifacts: [],
        ...(executionRunId ? { executionRunId } : {}),
      }) as IssueRun
    runsValue = [row("run-1", "execution:attempt-1"), row("run-2")]
    render(<IssueDetailPanel item={item({})} />)
    expect(screen.getByTestId("issue-run-open-run-1")).toHaveAttribute(
      "href",
      "/agent-runs?run=execution%3Aattempt-1"
    )
    expect(screen.queryByTestId("issue-run-open-run-2")).not.toBeInTheDocument()
  })

  it("publishes a run only after an explicit click in a shared workspace", async () => {
    const user = userEvent.setup()
    const project: IssueProject = {
      id: "container-1",
      projectId: "workspace-1",
      key: "MERC",
      name: "Mercury",
      status: "in_progress",
      priority: "medium",
      resources: [],
      createdAt: 0,
      updatedAt: 0,
    }
    const run = {
      id: "run-1",
      issueId: "i1",
      projectId: "workspace-1",
      adapterId: "agent-task",
      kind: "agent-task",
      targetId: "task-1",
      status: "succeeded",
      by: { kind: "human" },
      startedAt: 1,
      updatedAt: 2,
      artifacts: [],
    } as IssueRun
    runsValue = [run]
    collabWorkspaceValue = { id: "workspace-1", orgId: "org-1" }
    const value = item({ issueProjectId: "container-1" })
    render(<IssueDetailPanel item={value} projects={[project]} />)
    expect(mockPublishRun).not.toHaveBeenCalled()
    await user.click(screen.getByTestId("issue-run-share-run-1"))
    expect(mockPublishRun).toHaveBeenCalledWith(run, "MERC-1: Ship the board", {
      orgId: "org-1",
      workspaceId: "workspace-1",
    })
  })

  it("warns that a federated row is read-only, and does not for a local one", () => {
    const { rerender } = render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("issue-detail-read-only")).not.toBeInTheDocument()
    rerender(<IssueDetailPanel item={item({ kind: "github" })} />)
    expect(screen.getByTestId("issue-detail-read-only")).toBeInTheDocument()
  })

  it("offers an external link only for a federated row", () => {
    const { rerender } = render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("issue-detail-external-link")).not.toBeInTheDocument()
    rerender(<IssueDetailPanel item={item({ kind: "github" })} />)
    const link = screen.getByTestId("issue-detail-external-link")
    expect(link).toHaveAttribute("href", "https://github.test/o/r/issues/7")
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"))
  })

  it("renders the description only when there is one", () => {
    const { rerender } = render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByText("detail.description")).not.toBeInTheDocument()
    rerender(<IssueDetailPanel item={item({ description: "why this matters" })} />)
    expect(screen.getByText("why this matters")).toBeInTheDocument()
  })

  it("says 'no labels' rather than rendering an empty row", () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByText("labels.none")).toBeInTheDocument()
  })

  it("renders resolved labels", () => {
    render(
      <IssueDetailPanel
        item={item({ labelIds: ["l1"] })}
        labelsById={
          new Map([
            [
              "l1",
              {
                id: "l1",
                scope: "issue" as const,
                name: "bug",
                sortOrder: 0,
                createdAt: 0,
                updatedAt: 0,
              },
            ],
          ])
        }
      />
    )
    expect(screen.getByTestId("label-chip-l1")).toBeInTheDocument()
  })

  it("reads the activity trail only for a local row", () => {
    render(<IssueDetailPanel item={item({ kind: "github" })} />)
    expect(screen.queryByTestId("issue-detail-activity")).not.toBeInTheDocument()
  })

  it("localizes a status-change entry using the issue vocabulary, not stored text", () => {
    liveValue = [
      {
        id: "e1",
        issueId: "i1",
        kind: "status_changed",
        ts: 1,
        payload: { kind: "status_changed", from: "todo", to: "done", by: { kind: "human" } },
      },
    ]
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByTestId("issue-detail-activity")).toHaveTextContent(
      "activity.status_changed:status.todo,status.done"
    )
  })

  it.each(["external_departed", "external_returned"])(
    "renders %s in the activity trail",
    (kind) => {
      liveValue = [
        {
          id: "source",
          issueId: "i1",
          kind,
          ts: 1,
          payload: {
            kind,
            provider: "github",
            label: "o/r#1",
            by: { kind: "agent", id: "sync:github" },
          },
        },
      ]
      render(<IssueDetailPanel item={item()} />)
      expect(screen.getByTestId("issue-detail-activity")).toHaveTextContent(
        `activity.${kind}:github,o/r#1`
      )
    }
  )

  it("renders a comment's body alongside its activity line", () => {
    liveValue = [
      {
        id: "e2",
        issueId: "i1",
        kind: "commented",
        ts: 2,
        payload: { kind: "commented", commentId: "c1", body: "looks good", by: { kind: "human" } },
      },
    ]
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByText("looks good")).toBeInTheDocument()
    // The composer's send button carries the same label, so scope to the trail.
    expect(
      within(screen.getByTestId("issue-detail-activity")).getByText("detail.comment")
    ).toBeInTheDocument()
  })

  it("collapses a streak of run failures into one line with a count", () => {
    const failure = (id: string, ts: number) => ({
      id,
      issueId: "i1",
      kind: "run_failed",
      ts,
      payload: { kind: "run_failed", runId: id, adapterId: "fake", error: "boom" },
    })
    liveValue = [failure("f3", 3), failure("f2", 2), failure("f1", 1)]
    render(<IssueDetailPanel item={item()} />)
    const trail = screen.getByTestId("issue-detail-activity")
    expect(trail.querySelectorAll("li")).toHaveLength(1)
    expect(within(trail).getByTestId("activity-repeats-f3")).toHaveTextContent("detail.repeats")
  })

  it("closes when asked", () => {
    const onClose = jest.fn()
    render(<IssueDetailPanel item={item()} onClose={onClose} />)
    fireEvent.click(screen.getByTestId("issue-detail-close"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("renders no close button without a handler", () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("issue-detail-close")).not.toBeInTheDocument()
  })

  it("shows the project name when the caller resolved it", () => {
    render(
      <IssueDetailPanel
        item={item({ issueProjectId: "p1" })}
        projectNamesById={new Map([["p1", "Mercury"]])}
      />
    )
    expect(screen.getByText("Mercury")).toBeInTheDocument()
  })
})

describe("GitHub write-back", () => {
  const githubItem = (over: Partial<UnifiedIssueItem> = {}) =>
    item({
      kind: "github",
      unifiedId: "github:acme/one#7",
      sourceId: "acme/one#7",
      identifier: "acme/one#7",
      capabilities: { ...READ_ONLY_ISSUE_CAPABILITIES, canComment: true },
      ...over,
    })

  it("offers no GitHub actions on a local issue", () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("issue-writeback-comment")).not.toBeInTheDocument()
  })

  it("offers them on a mirrored row", () => {
    render(<IssueDetailPanel item={githubItem()} />)
    expect(screen.getByTestId("issue-writeback-comment")).toBeInTheDocument()
    expect(screen.getByTestId("issue-writeback-label")).toBeInTheDocument()
    expect(screen.getByTestId("issue-writeback-close")).toBeInTheDocument()
  })

  it("labels them as GitHub writes, not board controls", () => {
    // The board still refuses to drag these — position is derived from GitHub.
    render(<IssueDetailPanel item={githubItem()} />)
    expect(screen.getByText("writeback.sectionHint")).toBeInTheDocument()
    expect(screen.getByTestId("issue-detail-read-only")).toBeInTheDocument()
  })

  it("greys commenting out when the source says it cannot", () => {
    render(<IssueDetailPanel item={githubItem({ capabilities: READ_ONLY_ISSUE_CAPABILITIES })} />)
    expect(screen.getByTestId("issue-writeback-comment")).toBeDisabled()
  })

  it("greys closing out on an already-closed issue", () => {
    render(
      <IssueDetailPanel
        item={githubItem({ status: "done", statusCategory: statusCategoryOf("done") })}
      />
    )
    expect(screen.getByTestId("issue-writeback-close")).toBeDisabled()
  })

  it("opens no dialog until an action is chosen", () => {
    render(<IssueDetailPanel item={githubItem()} />)
    expect(screen.queryByTestId("github-writeback-dialog")).not.toBeInTheDocument()
  })

  it("opens the confirmation dialog for the chosen action", () => {
    render(<IssueDetailPanel item={githubItem()} />)
    fireEvent.click(screen.getByTestId("issue-writeback-label"))
    expect(screen.getByTestId("github-writeback-dialog")).toHaveTextContent("label")
  })

  it("targets the repo and number parsed from the mirror id", () => {
    render(<IssueDetailPanel item={githubItem()} />)
    fireEvent.click(screen.getByTestId("issue-writeback-comment"))
    expect(screen.getByTestId("github-writeback-dialog")).toHaveTextContent("acme/one#7")
  })

  it("hides the actions when the mirror id is unparseable", () => {
    // A malformed id must not produce a write aimed at the wrong issue.
    render(<IssueDetailPanel item={githubItem({ unifiedId: "github:garbage" })} />)
    expect(screen.queryByTestId("issue-writeback-comment")).not.toBeInTheDocument()
  })
})

describe("open in Pro IDE", () => {
  /** The button is now per-reference: one id per path found. */
  const testId = (path: string) => `issue-detail-open-in-pro-ide-${path}`

  beforeEach(() => {
    mockProIdeRoot = "/repo"
    mockDriveOpen.mockClear().mockResolvedValue(undefined)
    mockOpenFile.mockClear().mockResolvedValue(undefined)
  })

  it("offers the file an issue names in its title", async () => {
    render(<IssueDetailPanel item={item({ title: "crash in lib/foo/bar.ts:42" })} />)
    const button = await screen.findByTestId(testId("lib/foo/bar.ts"))
    fireEvent.click(button)
    await waitFor(() =>
      expect(mockDriveOpen).toHaveBeenCalledWith("/repo", "/repo/lib/foo/bar.ts", 42, undefined)
    )
  })

  it("finds a path in the description too", async () => {
    render(
      <IssueDetailPanel item={item({ title: "Login broken", description: "see src/auth.ts" })} />
    )
    fireEvent.click(await screen.findByTestId(testId("src/auth.ts")))
    await waitFor(() =>
      expect(mockDriveOpen).toHaveBeenCalledWith("/repo", "/repo/src/auth.ts", undefined, undefined)
    )
  })

  it("stays hidden when the issue names no file", async () => {
    // An affordance that is usually disabled teaches people to ignore it.
    render(<IssueDetailPanel item={item({ title: "The login button is the wrong colour" })} />)
    await waitFor(() => expect(screen.getByTestId("issue-detail-panel")).toBeInTheDocument())
    expect(screen.queryByTestId("issue-detail-file-references")).toBeNull()
  })

  it("stays hidden when no Pro IDE is bound", async () => {
    mockProIdeRoot = null
    render(<IssueDetailPanel item={item({ title: "crash in lib/a.ts" })} />)
    await waitFor(() => expect(screen.getByTestId("issue-detail-panel")).toBeInTheDocument())
    expect(screen.queryByTestId("issue-detail-file-references")).toBeNull()
  })

  it("falls back to the CLI opener when the companion extension is absent", async () => {
    mockDriveOpen.mockRejectedValueOnce(new Error("no extension connected"))
    render(<IssueDetailPanel item={item({ title: "crash in lib/a.ts" })} />)
    fireEvent.click(await screen.findByTestId(testId("lib/a.ts")))
    await waitFor(() =>
      expect(mockOpenFile).toHaveBeenCalledWith("/repo", "/repo/lib/a.ts", undefined, undefined)
    )
  })

  it("does not touch the issue's state — opening a file is not a run", async () => {
    render(<IssueDetailPanel item={item({ title: "crash in lib/a.ts" })} />)
    fireEvent.click(await screen.findByTestId(testId("lib/a.ts")))
    await waitFor(() => expect(mockDriveOpen).toHaveBeenCalled())
  })
})

/*
 * The editing surface. Every one of these controls reaches an export that had
 * no caller anywhere in the app before this change: `updateIssue` (title,
 * description, priority), `addIssueComment`, `moveIssueToProject`,
 * `addIssueLabel` / `removeIssueLabel` and `deleteIssue`.
 */
describe("editing", () => {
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
  const label: LabelRow = {
    id: "l1",
    scope: "issue",
    name: "bug",
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
  }

  function editable(over: Partial<React.ComponentProps<typeof IssueDetailPanel>> = {}) {
    const onAction = jest.fn()
    render(
      <IssueDetailPanel
        item={item()}
        labels={[label]}
        projects={[project]}
        assigneeOptions={[]}
        onAction={onAction}
        {...over}
      />
    )
    return onAction
  }

  it("renames through the title editor", async () => {
    const user = userEvent.setup()
    const onAction = editable()
    await user.click(screen.getByTestId("issue-detail-title"))
    await user.clear(screen.getByTestId("issue-detail-title-input"))
    await user.type(screen.getByTestId("issue-detail-title-input"), "Renamed{Enter}")
    expect(onAction).toHaveBeenCalledWith({ kind: "title", to: "Renamed" })
  })

  it("edits the description, and offers the editor even when it is empty", async () => {
    const user = userEvent.setup()
    const onAction = editable()
    await user.click(screen.getByTestId("issue-detail-description"))
    await user.type(screen.getByTestId("issue-detail-description-input"), "Because reasons")
    fireEvent.blur(screen.getByTestId("issue-detail-description-input"))
    expect(onAction).toHaveBeenCalledWith({ kind: "description", to: "Because reasons" })
  })

  it("changes status from the property menu", async () => {
    const user = userEvent.setup()
    const onAction = editable()
    await user.click(screen.getByTestId("issue-detail-status"))
    await user.click(await screen.findByTestId("issue-detail-status-done"))
    expect(onAction).toHaveBeenCalledWith({ kind: "status", to: "done" })
  })

  it("changes priority", async () => {
    const user = userEvent.setup()
    const onAction = editable()
    await user.click(screen.getByTestId("issue-detail-priority"))
    await user.click(await screen.findByTestId("issue-detail-priority-urgent"))
    expect(onAction).toHaveBeenCalledWith({ kind: "priority", to: "urgent" })
  })

  it("moves the issue to another container", async () => {
    const user = userEvent.setup()
    const onAction = editable()
    await user.click(screen.getByTestId("issue-detail-project"))
    await user.click(await screen.findByTestId("issue-detail-project-p1"))
    expect(onAction).toHaveBeenCalledWith({ kind: "project", issueProjectId: "p1" })
  })

  it("applies a label", async () => {
    const user = userEvent.setup()
    const onAction = editable()
    await user.click(screen.getByTestId("issue-detail-labels"))
    await user.click(await screen.findByTestId("issue-detail-labels-l1"))
    expect(onAction).toHaveBeenCalledWith({ kind: "addLabel", labelId: "l1" })
  })

  it("writes a comment through the caller's gate", async () => {
    const user = userEvent.setup()
    const onAction = editable()
    await user.type(screen.getByTestId("issue-comment-input"), "looks good")
    await user.click(screen.getByTestId("issue-comment-submit"))
    expect(onAction).toHaveBeenCalledWith({ kind: "comment", body: "looks good" })
  })

  it("offers no mention picker on a local issue, which has no roster to notify", () => {
    mockMentionCandidates.mockReturnValue([{ userId: "usr_bob", displayName: "Bob" }])
    editable()
    expect(mockMentionCandidates).toHaveBeenCalledWith(null)
    expect(screen.queryByRole("button", { name: "detail.mention.trigger" })).toBeNull()
  })

  it("routes delete through a confirmation", async () => {
    const user = userEvent.setup()
    const onRequestDelete = jest.fn()
    editable({ onRequestDelete })
    await user.click(screen.getByTestId("issue-detail-delete"))
    expect(onRequestDelete).toHaveBeenCalled()
  })

  it("locks the status menu while a run holds the issue", async () => {
    const user = userEvent.setup()
    editable({ running: true })
    await user.click(screen.getByTestId("issue-detail-status"))
    expect(await screen.findByTestId("issue-detail-status-in_progress")).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  })

  describe("federated rows", () => {
    it("renders the properties without triggers rather than offering doomed controls", () => {
      render(
        <IssueDetailPanel
          item={item({ kind: "github" })}
          labels={[label]}
          projects={[project]}
          assigneeOptions={[]}
          onAction={jest.fn()}
        />
      )
      expect(screen.queryByTestId("issue-detail-status")).not.toBeInTheDocument()
      expect(screen.getByTestId("issue-detail-status-static")).toBeInTheDocument()
    })

    it("gives them no comment composer — a mirror comment goes through write-back", () => {
      render(<IssueDetailPanel item={item({ kind: "agent-task" })} onAction={jest.fn()} />)
      expect(screen.queryByTestId("issue-comment-composer")).not.toBeInTheDocument()
    })

    it("refreshes a read-only member's comments on mirror invalidation", async () => {
      collabIssueValue = { orgId: "org-1", workspaceId: "ws-shared" }
      const shared = item({ kind: "collab", unifiedId: "collab:issue-1" })
      const { rerender } = render(<IssueDetailPanel item={shared} />)
      await waitFor(() => expect(mockSharedEvents).toHaveBeenCalledTimes(1))
      expect(screen.queryByTestId("issue-comment-composer")).not.toBeInTheDocument()
      mockSharedEvents.mockResolvedValue([
        {
          id: "event-1",
          kind: "commented",
          ts: 2,
          actor: { kind: "human", id: "usr_2" },
          payload: { body: "remote update" },
        },
      ])
      // A comment leaves the issue row as it was; the pull it caused is the signal.
      await act(async () => {
        await requestCollabRefresh(getActiveAccountId(), async () => ({
          status: "refreshed",
          orgId: "org-1",
          userId: "usr_1",
          issues: 1,
          workspaces: 1,
          members: 0,
          orgMember: true,
          plans: 0,
          runs: 0,
          legs: ["issues"],
        }))
      })
      expect(await screen.findByText("remote update")).toBeInTheDocument()
      rerender(<IssueDetailPanel item={{ ...shared, unifiedId: "collab:issue-2" }} />)
      expect(screen.queryByText("remote update")).not.toBeInTheDocument()
    })

    it("reads shared comments and refreshes after posting to the selected issue", async () => {
      collabIssueValue = { orgId: "org-1", workspaceId: "ws-shared" }
      const event = {
        id: "event-1",
        kind: "commented",
        ts: 1,
        actor: { kind: "human", id: "usr_1" },
        payload: { body: "first reply" },
      }
      mockSharedEvents
        .mockResolvedValueOnce([event])
        .mockResolvedValue([event, { ...event, id: "event-2", payload: { body: "new reply" } }])
      const user = userEvent.setup()
      render(
        <IssueDetailPanel
          item={item({
            kind: "collab",
            unifiedId: "collab:issue-1",
            capabilities: { ...READ_ONLY_ISSUE_CAPABILITIES, canComment: true },
          })}
          onAction={jest.fn()}
        />
      )
      expect(await screen.findByText("first reply")).toBeInTheDocument()
      expect(mockSharedEvents).toHaveBeenCalledWith("org-1", "issue-1")
      await user.type(screen.getByTestId("issue-comment-input"), "new reply")
      await user.click(screen.getByTestId("issue-comment-submit"))
      expect(await screen.findByText("new reply")).toBeInTheDocument()
      expect(screen.getAllByText("first reply")).toHaveLength(1)
    })

    it("routes collaboration comments through the writable source adapter", async () => {
      const user = userEvent.setup()
      const onAction = jest.fn()
      render(
        <IssueDetailPanel
          item={item({
            kind: "collab",
            unifiedId: "collab:issue-1",
            capabilities: { ...READ_ONLY_ISSUE_CAPABILITIES, canComment: true },
          })}
          onAction={onAction}
        />
      )
      await user.type(screen.getByTestId("issue-comment-input"), "shared update")
      await user.click(screen.getByTestId("issue-comment-submit"))
      expect(onAction).toHaveBeenCalledWith({ kind: "comment", body: "shared update" })
    })

    it("offers the issue's workspace members as mentions and sends the declared ids", async () => {
      collabIssueValue = { orgId: "org-1", workspaceId: "ws-shared" }
      mockMentionCandidates.mockReturnValue([{ userId: "usr_bob", displayName: "Bob" }])
      const user = userEvent.setup()
      const onAction = jest.fn()
      render(
        <IssueDetailPanel
          item={item({
            kind: "collab",
            unifiedId: "collab:issue-1",
            capabilities: { ...READ_ONLY_ISSUE_CAPABILITIES, canComment: true },
          })}
          onAction={onAction}
        />
      )

      // Scoped by the mirrored row, which is what the server validates against.
      expect(mockMentionCandidates).toHaveBeenCalledWith({
        orgId: "org-1",
        workspaceId: "ws-shared",
      })
      await user.type(screen.getByTestId("issue-comment-input"), "ping")
      await user.click(screen.getByRole("button", { name: "detail.mention.trigger" }))
      await user.click(await screen.findByRole("option", { name: "Bob" }))
      await user.click(screen.getByTestId("issue-comment-submit"))

      expect(onAction).toHaveBeenCalledWith({
        kind: "comment",
        body: "ping @Bob",
        mentions: ["usr_bob"],
      })
    })

    it("lets a shared issue be assigned to a workspace member, through the caller's gate", async () => {
      collabIssueValue = { orgId: "org-1", workspaceId: "ws-shared" }
      mockMentionCandidates.mockReturnValue([{ userId: "usr_bob", displayName: "Bob" }])
      const user = userEvent.setup()
      const onAction = jest.fn()
      render(
        <IssueDetailPanel
          item={item({
            kind: "collab",
            unifiedId: "collab:issue-1",
            capabilities: FULL_ISSUE_CAPABILITIES,
          })}
          assigneeOptions={[]}
          collabSelfUserId="usr_ada"
          onAction={onAction}
        />
      )
      // The shared row goes through the menu model, not the local picker.
      expect(screen.queryByTestId("assignee-picker-stub")).not.toBeInTheDocument()
      await user.click(screen.getByTestId("issue-detail-assignee-menu"))
      await user.click(await screen.findByTestId("issue-detail-assignee-menu-human:usr_bob"))
      expect(onAction).toHaveBeenCalledWith({
        kind: "assignee",
        to: { kind: "human", id: "usr_bob", label: "Bob" },
      })
    })

    it("keeps a read-only shared issue's assignee as text", () => {
      render(
        <IssueDetailPanel
          item={item({
            kind: "collab",
            unifiedId: "collab:issue-1",
            assignee: { kind: "human", id: "usr_bob", label: "Bob" },
            capabilities: READ_ONLY_ISSUE_CAPABILITIES,
          })}
          onAction={jest.fn()}
        />
      )
      expect(screen.getByTestId("issue-detail-assignee-menu-static")).toHaveTextContent("Bob")
    })

    it("offers no picker while the mirrored row is not loaded", () => {
      mockMentionCandidates.mockImplementation((scope) =>
        scope ? [{ userId: "usr_bob", displayName: "Bob" }] : []
      )
      render(
        <IssueDetailPanel
          item={item({
            kind: "collab",
            unifiedId: "collab:issue-1",
            capabilities: { ...READ_ONLY_ISSUE_CAPABILITIES, canComment: true },
          })}
          onAction={jest.fn()}
        />
      )
      expect(mockMentionCandidates).toHaveBeenCalledWith(null)
      expect(screen.getByTestId("issue-comment-composer")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "detail.mention.trigger" })).toBeNull()
    })

    it("never offers delete", () => {
      render(
        <IssueDetailPanel
          item={item({ kind: "github" })}
          onAction={jest.fn()}
          onRequestDelete={jest.fn()}
        />
      )
      expect(screen.queryByTestId("issue-detail-delete")).not.toBeInTheDocument()
    })
  })

  it("falls back to a read-only panel when the caller supplies no action handler", () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("issue-detail-status")).not.toBeInTheDocument()
    expect(screen.getByTestId("issue-detail-title")).toBeDisabled()
  })
})

/*
 * `linkIssueToGithub` had no caller anywhere in the app, which left the
 * `github-loop` adapter permanently refusing with `no-github-ref` for any
 * issue not created by the GitHub sync.
 */
describe("linking to GitHub", () => {
  it("offers the control for a local issue in a container with a bound repo", () => {
    render(<IssueDetailPanel item={item()} githubRepos={["acme/mercury"]} />)
    expect(screen.getByTestId("issue-detail-link-github")).toBeInTheDocument()
  })

  it("hides it when the container has no repo bound", () => {
    render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("issue-detail-link-github")).not.toBeInTheDocument()
  })

  it("hides it on a federated row, which already has its own identity", () => {
    render(
      <IssueDetailPanel
        item={item({ kind: "github", origin: { deepLinkHref: "x", sourceLabel: "GitHub" } })}
        githubRepos={["acme/mercury"]}
      />
    )
    expect(screen.queryByTestId("issue-detail-link-github")).not.toBeInTheDocument()
  })

  it("opens the dialog", async () => {
    const user = userEvent.setup()
    render(<IssueDetailPanel item={item()} githubRepos={["acme/mercury"]} />)
    await user.click(screen.getByTestId("issue-detail-link-github"))
    expect(await screen.findByTestId("link-github-issue-dialog")).toBeInTheDocument()
  })
})

describe("publishing and the GitHub conversation", () => {
  afterEach(() => {
    localIssueValue = undefined
    mockPublishTargets = []
  })

  it("offers publishing when the stored issue has somewhere to go", async () => {
    const user = userEvent.setup()
    localIssueValue = { id: "i1", title: "Ship the board", externalRefs: [] }
    mockPublishTargets = [{ kind: "github", id: "github:acme/app", repoFullName: "acme/app" }]
    render(<IssueDetailPanel item={item()} />)
    await user.click(screen.getByTestId("issue-detail-publish"))
    expect(await screen.findByTestId("publish-dialog-stub")).toHaveTextContent("i1:1")
  })

  it("shows what the latest run handed back, with the stored issue and every run", () => {
    localIssueValue = { id: "i1", title: "Ship the board", externalRefs: [] }
    runsValue = [
      {
        id: "run-1",
        issueId: "i1",
        adapterId: "agent-task",
        kind: "agent-task",
        status: "succeeded",
        artifacts: [],
      },
    ]
    render(<IssueDetailPanel item={item({ status: "in_review", statusCategory: "started" })} />)
    expect(screen.getByTestId("run-result-stub")).toBeInTheDocument()
    expect(runResultMock).toHaveBeenCalledWith({ issue: localIssueValue, runs: runsValue })
    runsValue = []
  })

  it("hides publishing with no target", () => {
    localIssueValue = { id: "i1", title: "Ship the board", externalRefs: [] }
    render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("issue-detail-publish")).not.toBeInTheDocument()
  })

  it("shows the GitHub conversation of a mirrored GitHub row", () => {
    render(
      <IssueDetailPanel
        item={item({
          kind: "github",
          unifiedId: "github:acme/app#5",
          sourceId: "acme/app#5",
          origin: { deepLinkHref: "x", sourceLabel: "GitHub" },
        })}
      />
    )
    expect(screen.getByTestId("github-comments-stub")).toHaveTextContent("acme/app#5")
  })

  it("shows the GitHub conversation of a local issue linked to GitHub", () => {
    localIssueValue = {
      id: "i1",
      title: "Ship the board",
      githubRef: { repoFullName: "acme/app", number: 12, htmlUrl: "u" },
    }
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByTestId("github-comments-stub")).toHaveTextContent("acme/app#12")
  })

  it("shows it for an imported issue too, which carries only the external link", () => {
    localIssueValue = {
      id: "i1",
      title: "Ship the board",
      externalRefs: [{ provider: "github", externalId: "acme/app#12" }],
    }
    render(<IssueDetailPanel item={item()} />)
    expect(screen.getByTestId("github-comments-stub")).toHaveTextContent("acme/app#12")
  })

  it("has no GitHub conversation for a local issue that is not on GitHub", () => {
    localIssueValue = { id: "i1", title: "Ship the board" }
    render(<IssueDetailPanel item={item()} />)
    expect(screen.queryByTestId("github-comments-stub")).not.toBeInTheDocument()
  })
})

describe("the comment box", () => {
  beforeEach(() => __resetCommentDraftsForTesting())

  it("keeps each issue's draft with that issue, and sends it only there (audit A13)", async () => {
    const user = userEvent.setup()
    const a = item({ sourceId: "a", unifiedId: "local:a", title: "Issue A" })
    const b = item({ sourceId: "b", unifiedId: "local:b", title: "Issue B" })
    const actionA = jest.fn()
    const actionB = jest.fn()
    const { rerender } = render(<IssueDetailPanel item={a} onAction={actionA} />)
    await user.type(screen.getByTestId("issue-comment-input"), "A draft")
    rerender(<IssueDetailPanel item={b} onAction={actionB} />)
    expect(screen.getByTestId("issue-comment-input")).toHaveValue("")
    expect(screen.getByTestId("issue-comment-submit")).toBeDisabled()
    rerender(<IssueDetailPanel item={a} onAction={actionA} />)
    expect(screen.getByTestId("issue-comment-input")).toHaveValue("A draft")
    await user.click(screen.getByTestId("issue-comment-submit"))
    expect(actionA).toHaveBeenCalledWith({ kind: "comment", body: "A draft" })
    expect(actionB).not.toHaveBeenCalled()
  })

  it("keeps the text until the write settles, and after a write that did not land (audit A14)", async () => {
    const user = userEvent.setup()
    let finish!: (value: {
      applied: number
      queued: number
      skipped: number
      failed: number
    }) => void
    const onAction = jest.fn(
      () =>
        new Promise<{ applied: number; queued: number; skipped: number; failed: number }>(
          (resolve) => {
            finish = resolve
          }
        )
    )
    render(<IssueDetailPanel item={item()} onAction={onAction} />)
    await user.type(screen.getByTestId("issue-comment-input"), "Please retain")
    await user.click(screen.getByTestId("issue-comment-submit"))
    expect(onAction).toHaveBeenCalledWith({ kind: "comment", body: "Please retain" })
    expect(screen.getByTestId("issue-comment-input")).toHaveValue("Please retain")
    finish({ applied: 0, queued: 0, skipped: 0, failed: 1 })
    await waitFor(() => expect(screen.getByTestId("issue-comment-input")).not.toBeDisabled())
    expect(screen.getByTestId("issue-comment-input")).toHaveValue("Please retain")
  })

  it("clears the text once the comment was written", async () => {
    const user = userEvent.setup()
    const onAction = jest.fn(async () => ({ applied: 1, queued: 0, skipped: 0, failed: 0 }))
    render(<IssueDetailPanel item={item()} onAction={onAction} />)
    await user.type(screen.getByTestId("issue-comment-input"), "Done")
    await user.click(screen.getByTestId("issue-comment-submit"))
    await waitFor(() => expect(screen.getByTestId("issue-comment-input")).toHaveValue(""))
  })
  it("clears the text once a shared comment is queued", async () => {
    const user = userEvent.setup()
    const onAction = jest.fn(async () => ({ applied: 0, queued: 1, skipped: 0, failed: 0 }))
    render(<IssueDetailPanel item={item()} onAction={onAction} />)
    await user.type(screen.getByTestId("issue-comment-input"), "Done")
    await user.click(screen.getByTestId("issue-comment-submit"))
    await waitFor(() => expect(screen.getByTestId("issue-comment-input")).toHaveValue(""))
  })
})

describe("an edit that was open while the row changed", () => {
  it("is sent against the revision it started from, and an untouched one is not sent", async () => {
    const user = userEvent.setup()
    const onAction = jest.fn()
    const open = item({ title: "Before", revision: 3 })
    const { rerender } = render(<IssueDetailPanel item={open} onAction={onAction} />)
    await user.click(screen.getByTestId("issue-detail-title"))
    const moved = { ...open, title: "Somebody else's", revision: 4 }
    rerender(<IssueDetailPanel item={moved} onAction={onAction} />)
    fireEvent.blur(screen.getByTestId("issue-detail-title-input"))
    expect(onAction).not.toHaveBeenCalled()

    rerender(<IssueDetailPanel item={open} onAction={onAction} />)
    await user.click(screen.getByTestId("issue-detail-title"))
    rerender(<IssueDetailPanel item={moved} onAction={onAction} />)
    fireEvent.change(screen.getByTestId("issue-detail-title-input"), {
      target: { value: "Mine" },
    })
    fireEvent.blur(screen.getByTestId("issue-detail-title-input"))
    expect(onAction).toHaveBeenCalledWith({ kind: "title", to: "Mine" }, { baseRevision: 3 })
  })
})
