const dispatchInterruptApproval = jest.fn(async () => ({ accepted: true }))
jest.mock("@/lib/execution/run-control-dispatch", () => ({
  ...jest.requireActual("@/lib/execution/run-control-dispatch"),
  dispatchInterruptApproval: (...args: unknown[]) =>
    (dispatchInterruptApproval as (...a: unknown[]) => unknown)(...args),
}))
let mockHostProfile = "desktop"
jest.mock("@/hooks/use-host-profile", () => ({
  useHostProfile: () => mockHostProfile,
}))
jest.mock("./managed-desktop-results", () => ({
  ManagedDesktopResults: ({ runId, taskId }: { runId?: string; taskId?: string }) => (
    <div data-testid="managed-desktop-results">
      {runId}:{taskId}
    </div>
  ),
}))
jest.mock("@/components/agent/external-agent/sandbox-run-receipt", () => ({
  SandboxRunReceipts: ({ runId }: { runId?: string }) => (
    <div data-testid="sandbox-run-receipts">{runId}</div>
  ),
}))
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { RunDetailPane } from "./run-detail-pane"
import type { RunControlActions } from "@/hooks/agent-runs/use-agent-run-actions"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import type { RunDetailProjection } from "@/lib/execution/run-detail-model"
jest.mock("@/components/source-control/diff-viewer", () => ({
  DiffViewer: ({ diff }: { diff: { oldContent: string; newContent: string } }) => (
    <pre data-testid="approval-diff">
      {diff.oldContent}
      {diff.newContent}
    </pre>
  ),
}))

jest.mock("next-intl", () => ({
  useFormatter: () => ({
    relativeTime: () => "5 minutes ago",
    number: (value: number) => `$${value}`,
  }),
  useNow: () => new Date(),
  useTranslations: (namespace?: string) => (key: string, values?: Record<string, unknown>) => {
    const full = namespace === "agentRuns.status" ? `status.${key}` : key
    return values ? `${full}:${JSON.stringify(values)}` : full
  },
}))

let detailState: Record<string, unknown>
jest.mock("./squad-review-form", () => ({
  isRenderableSquadReview: (interrupt: { reviewKind?: string }) =>
    interrupt.reviewKind !== undefined,
  SquadReviewForm: ({
    interrupt,
    onDecide,
  }: {
    interrupt: { reviewKind: string }
    onDecide: (action: string, decision: unknown) => void
  }) => (
    <button
      type="button"
      data-testid="squad-review-form"
      onClick={() => onDecide("approve", { kind: interrupt.reviewKind, extraTokens: 5000 })}
    >
      form:{interrupt.reviewKind}
    </button>
  ),
}))
const acknowledgeRuns = jest.fn(async (_keys: string[]) => undefined)
jest.mock("@/lib/db/run-acknowledgements", () => ({
  ...jest.requireActual("@/lib/db/run-acknowledgements"),
  acknowledgeRuns: (keys: string[]) => acknowledgeRuns(keys),
}))

jest.mock("@/hooks/agent-runs/use-execution-run-detail", () => ({
  useExecutionRunDetail: () => detailState,
}))
// The delegate review reads the fusion database behind the gate; its own test
// covers that. Here the contract is the mount: which run kind gets it, which
// interrupt it is handed, and that it owns approve / deny.
jest.mock("./delegate-review-pane", () => ({
  isFusionApprovalInterrupt: (interrupt: { type?: string } | null | undefined) =>
    interrupt?.type === "fusion_approval",
  DelegateReviewPane: ({
    runId,
    interrupt,
    onDecide,
  }: {
    runId: string
    interrupt?: { id: string } | null
    onDecide?: (action: "approve" | "deny") => void
  }) => (
    <button type="button" data-testid="delegate-review-pane" onClick={() => onDecide?.("approve")}>
      pane:{runId}:{interrupt?.id ?? "none"}
    </button>
  ),
}))

function emptyDetail(over: Partial<RunDetailProjection> = {}): RunDetailProjection {
  return {
    activities: [],
    omittedActivityCount: 0,
    artifacts: [],
    verifications: [],
    changes: [],
    ...over,
  }
}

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
    allowedActions: ["stop", "open_details"],
    ...over,
  }
}

function makeActions(over: Partial<RunControlActions> = {}): RunControlActions {
  return {
    pendingRowId: null,
    can: (r, action) => (r.allowedActions ?? []).includes(action),
    dispatch: jest.fn().mockResolvedValue({ accepted: true }),
    ...over,
  }
}

beforeEach(() => {
  detailState = {
    run: undefined,
    detail: emptyDetail(),
    interrupts: [],
    journalAvailable: true,
    isLoading: false,
  }
})

describe("RunDetailPane", () => {
  it.each(["completed", "approval"])(
    "shows saved Bot Changes and Tests for %s runs",
    async (phase) => {
      const evidence = {
        snapshot: {
          id: "snapshot",
          baseSha: "base",
          headSha: "head",
          files: [
            {
              path: "navigation.test.ts",
              oldContent: "10 tests",
              newContent: "40 tests",
              mode: "100644",
            },
          ],
        },
        report: {
          tests: [
            { command: "pnpm test --runInBand", exitCode: 0, output: "40 passed" },
            { command: "pnpm lint", exitCode: 1, output: "Lint failed" },
          ],
        },
        testEvidence: "agent-reported",
      }
      if (phase === "completed")
        detailState.botResult = { output: { status: "published", ...evidence } }
      else {
        detailState.run = {
          id: "run-1",
          kind: "bot",
          latestSnapshot: { pendingInterrupt: { id: "approval" } },
        }
        detailState.interrupts = [
          { id: "approval", type: "bot_approval", status: "pending", approvalDetail: evidence },
        ]
      }
      render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
      const user = userEvent.setup()
      expect(screen.getByRole("tab", { name: /tabs\.changes/ })).toHaveTextContent("1")
      expect(screen.getByRole("tab", { name: /tabs\.tests/ })).toHaveTextContent("2")
      await user.click(screen.getByRole("tab", { name: /tabs\.changes/ }))
      const changes = screen.getByRole("tabpanel", { name: /tabs\.changes/ })
      expect(within(changes).getByText("navigation.test.ts")).toBeVisible()
      expect(within(changes).getByTestId("approval-diff")).toHaveTextContent("10 tests40 tests")
      expect(within(changes).queryByText("detail.noChanges")).not.toBeInTheDocument()
      await user.click(screen.getByRole("tab", { name: /tabs\.tests/ }))
      const tests = screen.getByRole("tabpanel", { name: /tabs\.tests/ })
      expect(within(tests).getByText("pnpm test --runInBand")).toBeVisible()
      expect(within(tests).getByText("40 passed")).toBeVisible()
      expect(within(tests).getByText("Lint failed")).toBeVisible()
      expect(within(tests).getByText("botApproval.agentReported")).toBeVisible()
      expect(within(tests).queryByText("detail.noTests")).not.toBeInTheDocument()
      expect(within(tests).queryByText(/tests.counts/)).not.toBeInTheDocument()
    }
  )

  it("uses authoritative final Bot evidence without duplicating generic changed paths", async () => {
    detailState.journalAvailable = false
    detailState.detail = emptyDetail({
      changes: [
        { path: "file.ts", sensitive: false },
        { path: "other.ts", sensitive: false },
      ],
    })
    detailState.botResult = {
      output: {
        snapshot: {
          id: "final",
          files: [{ path: "file.ts", oldContent: "before", newContent: "after" }],
        },
      },
    }
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    expect(screen.getByRole("tab", { name: /tabs\.changes/ })).toHaveTextContent("2")
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.changes/ }))
    expect(screen.getAllByText("file.ts")).toHaveLength(1)
    expect(screen.getByText("other.ts")).toBeVisible()
    expect(screen.queryByText("detail.journalUnavailable")).not.toBeInTheDocument()
  })

  it("retains raw diff-only snapshots and distinguishes capture failure from no changes", async () => {
    detailState.botResult = {
      output: { snapshot: { id: "raw", files: [], diff: "+retained patch" } },
    }
    const view = render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.changes/ }))
    expect(screen.getByText("+retained patch")).toBeVisible()
    detailState.botResult = { output: { snapshotError: "Snapshot too large" } }
    view.rerender(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    expect(screen.getByText(/Snapshot too large/)).toBeVisible()
    expect(screen.queryByText("detail.noChanges")).not.toBeInTheDocument()
  })

  it("does not infer successful tests from malformed Bot report entries", async () => {
    detailState.botResult = {
      output: { report: { tests: [{ command: "test", exitCode: "0", output: "passed" }] } },
    }
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.tests/ }))
    expect(screen.getByText("detail.noTests")).toBeVisible()
    expect(screen.queryByText("tests.passed")).not.toBeInTheDocument()
  })
  /** It used to stand between the masthead and the tabs, and scrolled away with them. */
  it("answers questions in the dock under every tab, and opens it again for another one", async () => {
    const ask = (id: string) => {
      detailState.interrupts = [
        { id, type: "tool_approval", status: "pending", title: `Run ${id}`, toolName: "Bash" },
      ]
      detailState.run = {
        id: "run-1",
        currentRevision: 1,
        latestSnapshot: { pendingInterrupt: { id }, allowedActions: ["approve", "deny", "stop"] },
      }
    }
    ask("one")
    const actions = makeActions()
    const { rerender } = render(<RunDetailPane row={row()} actions={actions} />)
    const dock = screen.getByTestId("run-dock")
    const question = within(dock).getByRole("region", { name: "Run one" })
    expect(question).toHaveTextContent("Bash")
    // The masthead keeps only what controls the run.
    const masthead = screen.getByTestId("run-masthead")
    expect(within(masthead).getAllByRole("button")).toHaveLength(1)
    expect(within(masthead).getByRole("button", { name: "actions.stop" })).toBeEnabled()

    const user = userEvent.setup()
    await user.click(screen.getByRole("tab", { name: /tabs\.changes/ }))
    expect(question).toBeVisible()
    await user.click(within(dock).getByRole("button", { name: "dock.collapse" }))
    expect(question).not.toBeVisible()

    ask("two")
    rerender(<RunDetailPane row={row()} actions={actions} />)
    expect(within(dock).getByRole("region", { name: "Run two" })).toBeVisible()
    await user.click(within(dock).getByRole("button", { name: "actions.deny" }))
    expect(actions.dispatch).toHaveBeenCalledWith(expect.anything(), "deny", {
      reviewedRun: detailState.run,
    })
  })

  it("names a question this device never received by what the snapshot says", () => {
    detailState.run = {
      id: "run-1",
      currentRevision: 1,
      latestSnapshot: {
        pendingInterrupt: { id: "x", title: "Approval required" },
        allowedActions: ["approve"],
      },
    }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    const question = screen.getByTestId("run-question")
    expect(question).toHaveTextContent("Approval required")
    expect(within(question).getAllByRole("button")).toHaveLength(1)
  })

  it("scrolls the tab strip on a narrow screen instead of widening the page", () => {
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    expect(screen.getByRole("tablist")).toHaveClass("sticky", "overflow-x-auto")
  })

  it("shows what one agent asks of another above the verbs that answer it (ADR-0278)", async () => {
    detailState.interrupts = [
      {
        id: "peer-approval",
        type: "delegation_approval",
        status: "pending",
        title: "Planners → Reviewer: Review",
        approvalMessage: "Look for races",
        approvalDetail: { from: "Planners", to: "Reviewer" },
      },
    ]
    detailState.run = {
      id: "run-1",
      currentRevision: 2,
      latestSnapshot: {
        pendingInterrupt: { id: "peer-approval" },
        allowedActions: ["approve", "deny"],
      },
    }
    render(<RunDetailPane row={row({ kind: "delegation" })} actions={makeActions()} />)
    const region = screen.getByRole("region", { name: "Planners → Reviewer: Review" })
    expect(within(region).getByText("Planners → Reviewer: Review")).toBeVisible()
    expect(within(region).getByText("Look for races")).toBeVisible()
    expect(screen.getAllByRole("button", { name: "actions.approve" })).toHaveLength(1)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.approvals/ }))
    const approvals = screen.getByRole("tabpanel", { name: /tabs\.approvals/ })
    expect(within(approvals).getByText("Look for races")).toBeVisible()
  })

  it("shows a concrete Bot command request separately from publication approval", () => {
    detailState.interrupts = [
      {
        id: "command-approval",
        type: "bot_approval",
        status: "pending",
        title: "Run tests",
        approvalDetail: {
          model: "swe-2-medium",
          externalAgent: { toolName: "exec", input: { command: "pnpm test --runInBand" } },
          command: { command: "pnpm test --runInBand", cwd: "/owned/checkout" },
        },
      },
    ]
    detailState.run = {
      id: "run-1",
      currentRevision: 2,
      latestSnapshot: {
        pendingInterrupt: { id: "command-approval" },
        allowedActions: ["approve", "deny"],
      },
    }
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    const region = screen.getByRole("region", { name: "Run tests" })
    expect(within(region).getByText("botApproval.commandTitle")).toBeVisible()
    expect(within(region).getByText(/pnpm test --runInBand/)).toBeVisible()
    expect(within(region).getByText("botApproval.command")).toBeVisible()
    expect(within(region).queryByText("botApproval.publication")).not.toBeInTheDocument()
    expect(within(region).getByRole("button", { name: "actions.approve" })).toBeEnabled()
  })

  it("shows retained blocked Bot patches and command evidence without an approval", async () => {
    detailState = {
      ...detailState,
      botResult: {
        summary: "Fork publication is blocked; patch retained",
        output: {
          status: "blocked",
          model: "swe-2-medium",
          testEvidence: "agent-reported",
          report: { tests: [{ command: "pnpm test", exitCode: 0 }] },
          snapshot: {
            id: "retained",
            baseSha: "base",
            headSha: "head",
            files: [{ path: "run.sh", oldContent: "exit 1", newContent: "exit 0", mode: "100755" }],
          },
        },
      },
    }
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.artifacts/ }))
    expect(screen.getByText("Fork publication is blocked; patch retained")).toBeInTheDocument()
    expect(screen.getByTestId("approval-diff")).toHaveTextContent("exit 0")
    expect(screen.getByText("100755")).toBeInTheDocument()
    expect(screen.getByText("botApproval.agentReported")).toBeInTheDocument()
    expect(screen.getByText(/pnpm test/)).toBeInTheDocument()
    expect(screen.queryByText("detail.noArtifacts")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "actions.approve" })).not.toBeInTheDocument()
  })

  it("shows a Bot run's model cost and says how many calls could not be priced", () => {
    detailState = {
      ...detailState,
      botCost: { spentUsd: 0.25, unpricedInvocations: 1, invocations: 3 },
    }
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    const cost = screen.getByTestId("run-bot-cost")
    expect(cost).toHaveTextContent('detail.modelCostValue:{"amount":"$0.25","count":3}')
    expect(cost).toHaveTextContent('detail.modelCostUnpriced:{"count":1}')
  })

  it("omits the cost row for a run with no cost ledger", () => {
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    expect(screen.queryByTestId("run-bot-cost")).not.toBeInTheDocument()
  })

  it("renders scalar Bot results without assuming a patch schema", async () => {
    detailState = { ...detailState, botResult: { summary: "Diagnostic", output: ["pending", 2] } }
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.artifacts/ }))
    expect(screen.getByText(/"pending"/)).toBeInTheDocument()
  })

  it("shows immutable Bot contents with adjacent decisions through the shared control path", async () => {
    const interrupt = {
      id: "approval",
      type: "bot_approval",
      status: "pending",
      title: "Publish repair",
      createdAt: Date.now(),
      approvalDetail: {
        snapshot: {
          id: "snapshot",
          baseSha: "base-sha",
          headSha: "head-sha",
          files: [{ path: "a.ts", oldContent: "old code", newContent: "new code" }],
        },
        model: "swe-2-medium",
        sessionId: "session-1",
        testEvidence: "agent-reported",
        report: { tests: [{ command: "pnpm test", exitCode: 0 }] },
        approvedActions: [{ actionId: "createComment", input: { body: "Exact review text" } }],
      },
    }
    detailState.interrupts = [interrupt]
    detailState.run = {
      id: "run-1",
      currentRevision: 12,
      latestSnapshot: {
        pendingInterrupt: { id: "approval" },
        allowedActions: ["approve", "deny", "stop"],
      },
    }
    const actions = makeActions()
    render(<RunDetailPane row={row({ kind: "bot", allowedActions: ["stop"] })} actions={actions} />)
    const region = screen.getByTestId("bot-approval")
    expect(within(region).getByTestId("approval-diff")).toHaveTextContent("old codenew code")
    expect(within(region).getByText("swe-2-medium")).toBeVisible()
    expect(within(region).getByText(/Exact review text/)).toBeVisible()
    expect(within(region).getByText("botApproval.agentReported")).toBeVisible()
    fireEvent.click(within(region).getByRole("button", { name: "actions.approve" }))
    await waitFor(() =>
      expect(actions.dispatch).toHaveBeenCalledWith(expect.anything(), "approve", {
        reviewedRun: detailState.run,
      })
    )
  })

  it("hides bare Bot approval verbs when concrete detail is unavailable", () => {
    detailState.interrupts = [
      {
        id: "approval",
        type: "bot_approval",
        status: "pending",
        title: "Pending",
        createdAt: Date.now(),
      },
    ]
    detailState.run = {
      id: "run-1",
      currentRevision: 12,
      latestSnapshot: {
        pendingInterrupt: { id: "approval" },
        allowedActions: ["approve", "deny", "stop"],
      },
    }
    render(
      <RunDetailPane
        row={row({ kind: "bot", allowedActions: ["approve", "deny", "stop"] })}
        actions={makeActions()}
      />
    )
    expect(screen.queryByRole("button", { name: "actions.approve" })).not.toBeInTheDocument()
    expect(screen.getByText("botApproval.detailUnavailable")).toBeVisible()
    expect(screen.getByRole("button", { name: "actions.stop" })).toBeVisible()
  })

  it("renders the declared approval risk as a badge only when present", () => {
    detailState.interrupts = [
      {
        id: "approval",
        type: "bot_approval",
        status: "pending",
        title: "Publish repair",
        createdAt: Date.now(),
        approvalRisk: "high",
        approvalDetail: { approvedActions: [{ input: { body: "Exact" } }] },
      },
    ]
    detailState.run = {
      id: "run-1",
      currentRevision: 12,
      latestSnapshot: {
        pendingInterrupt: { id: "approval" },
        allowedActions: ["approve", "deny", "stop"],
      },
    }
    const { unmount } = render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    const region = screen.getByTestId("bot-approval")
    const badge = within(region).getByText("botApproval.risk.high")
    expect(badge).toHaveAttribute("data-tone", "danger")
    unmount()

    const [first] = detailState.interrupts as Array<Record<string, unknown>>
    detailState.interrupts = [{ ...first, approvalRisk: undefined }]
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    expect(screen.queryByText(/botApproval\.risk\./)).not.toBeInTheDocument()
  })

  it("keeps historical Bot publication detail readable in approvals", async () => {
    detailState.interrupts = [
      {
        id: "old",
        type: "bot_approval",
        status: "approved",
        title: "Earlier publication",
        createdAt: Date.now(),
        approvalDetail: { approvedActions: [{ input: { body: "Historical exact comment" } }] },
      },
    ]
    render(<RunDetailPane row={row({ kind: "bot" })} actions={makeActions()} />)
    await userEvent.click(screen.getByRole("tab", { name: /tabs.approvals/ }))
    expect(screen.getByText(/Historical exact comment/)).toBeVisible()
  })
  it("links a mirrored run to its conversation without requiring an IM binding", () => {
    render(
      <RunDetailPane
        row={row({ sessionId: "chat-a", runId: "perf-run" })}
        actions={makeActions()}
      />
    )
    expect(screen.getByRole("link", { name: "actions.openConversation" })).toHaveAttribute(
      "href",
      "/?session=chat-a"
    )
    expect(screen.getByRole("link", { name: "actions.performanceEvidence" })).toHaveAttribute(
      "href",
      "/performance?runId=perf-run&tab=captures"
    )
  })

  it("renders a control button for every allowed verb and none besides", () => {
    render(
      <RunDetailPane row={row({ allowedActions: ["pause", "stop"] })} actions={makeActions()} />
    )
    expect(screen.getByRole("button", { name: "actions.pause" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "actions.stop" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "actions.resume" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "actions.retry" })).not.toBeInTheDocument()
  })

  it("shows a host authorization challenge when a control click needs consent", async () => {
    const actions = makeActions({
      dispatch: jest.fn().mockResolvedValue({
        accepted: false,
        reason: "host_consent_required",
        consentCode: "TEST-4821",
      }),
    })
    render(<RunDetailPane row={row()} actions={actions} />)
    fireEvent.click(screen.getByRole("button", { name: "actions.stop" }))
    const status = await screen.findByRole("status")
    expect(status).toHaveTextContent("outcome.host_consent_required")
    expect(status).toHaveTextContent("TEST-4821")
  })

  it("dispatches the verb that was pressed", async () => {
    const actions = makeActions()
    render(<RunDetailPane row={row()} actions={actions} />)
    fireEvent.click(screen.getByRole("button", { name: "actions.stop" }))
    await waitFor(() => expect(actions.dispatch).toHaveBeenCalled())
    expect(actions.dispatch).toHaveBeenCalledWith(expect.anything(), "stop", {})
  })

  it("disables the controls while a command is in flight", () => {
    render(<RunDetailPane row={row()} actions={makeActions({ pendingRowId: "journal:run-1" })} />)
    expect(screen.getByRole("button", { name: "actions.stop" })).toBeDisabled()
  })

  it("surfaces a refusal instead of failing silently", async () => {
    const actions = makeActions({
      dispatch: jest.fn().mockResolvedValue({ accepted: false, reason: "revision_conflict" }),
    })
    render(<RunDetailPane row={row()} actions={actions} />)
    fireEvent.click(screen.getByRole("button", { name: "actions.stop" }))
    expect(await screen.findByRole("status")).toHaveTextContent("outcome.revision_conflict")
  })

  it("names the degradation when a steer could not be delivered", async () => {
    const actions = makeActions({
      can: () => true,
      dispatch: jest.fn().mockResolvedValue({
        accepted: false,
        reason: "steer_degraded",
        degradedReason: "no_active_run",
      }),
    })
    render(<RunDetailPane row={row({ allowedActions: ["steer"] })} actions={actions} />)
    fireEvent.change(screen.getByLabelText("actions.steerPlaceholder"), {
      target: { value: "focus on the tests" },
    })
    fireEvent.click(screen.getByRole("button", { name: "actions.steer" }))
    expect(await screen.findByRole("status")).toHaveTextContent("degraded.no_active_run")
  })

  /** The message is still the user's — clearing it would drop what they typed. */
  it("keeps the steer text when the steer was not accepted", async () => {
    const actions = makeActions({
      can: (_r, a) => a === "steer",
      dispatch: jest.fn().mockResolvedValue({ accepted: false, reason: "steer_degraded" }),
    })
    render(<RunDetailPane row={row({ allowedActions: ["steer"] })} actions={actions} />)
    const input = screen.getByLabelText("actions.steerPlaceholder") as HTMLInputElement
    fireEvent.change(input, { target: { value: "keep me" } })
    fireEvent.click(screen.getByRole("button", { name: "actions.steer" }))
    await screen.findByRole("status")
    expect(input.value).toBe("keep me")
  })

  it("clears the steer box once the message was accepted", async () => {
    const actions = makeActions({ can: (_r, a) => a === "steer" })
    render(<RunDetailPane row={row({ allowedActions: ["steer"] })} actions={actions} />)
    const input = screen.getByLabelText("actions.steerPlaceholder") as HTMLInputElement
    fireEvent.change(input, { target: { value: "go" } })
    fireEvent.click(screen.getByRole("button", { name: "actions.steer" }))
    await waitFor(() => expect(input.value).toBe(""))
  })

  it("offers no steer box on a kind with no live input lane", () => {
    render(<RunDetailPane row={row({ allowedActions: ["stop"] })} actions={makeActions()} />)
    expect(screen.queryByLabelText("actions.steerPlaceholder")).not.toBeInTheDocument()
  })

  it("shows a verification result with its counts", async () => {
    detailState = {
      ...detailState,
      detail: emptyDetail({
        verifications: [
          {
            id: "v1",
            title: "Tests",
            kind: "verification",
            verification: { conclusion: "failed", passed: 3, failed: 1, skipped: 0, total: 4 },
          },
        ],
      }),
    }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.tests/ }))
    expect(screen.getByText("tests.failed")).toBeInTheDocument()
    expect(screen.getByText(/"failed":1/)).toBeInTheDocument()
  })

  /** A silent green on unparseable output is the failure this whole path avoids. */
  it("says inconclusive out loud rather than printing 0 failed", async () => {
    detailState = {
      ...detailState,
      detail: emptyDetail({
        verifications: [
          {
            id: "v1",
            title: "Tests",
            kind: "verification",
            verification: {
              conclusion: "inconclusive",
              passed: 0,
              failed: 0,
              skipped: 0,
              total: 0,
            },
          },
        ],
      }),
    }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.tests/ }))
    expect(screen.getByText("tests.inconclusive")).toBeInTheDocument()
    expect(screen.getByText("tests.inconclusiveHint")).toBeInTheDocument()
    expect(screen.queryByText(/"failed":0/)).not.toBeInTheDocument()
  })

  it("lists changed paths and flags the sensitive ones", async () => {
    detailState = {
      ...detailState,
      detail: emptyDetail({
        changes: [
          { path: "src/a.ts", changeKind: "modified", sensitive: false },
          { path: ".env", changeKind: "modified", sensitive: true },
        ],
      }),
    }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.changes/ }))
    expect(screen.getByText("src/a.ts")).toBeInTheDocument()
    expect(screen.getByText(".env")).toBeInTheDocument()
    expect(screen.getByText("detail.sensitive")).toBeInTheDocument()
  })

  it("warns when the change list is known to be incomplete", async () => {
    detailState = {
      ...detailState,
      detail: emptyDetail({
        changes: [{ path: "src/a.ts", sensitive: false }],
        changeSummary: {
          counts: {},
          eventCount: 1,
          overflowCount: 9,
          completeness: "complete",
        },
      }),
    }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.changes/ }))
    expect(screen.getByText("detail.changesIncomplete")).toBeInTheDocument()
  })

  /**
   * On a device that never received the journal, an empty Changes list would
   * claim the run touched no files.
   */
  it("says the journal is unavailable rather than showing an empty change list", async () => {
    detailState = { ...detailState, journalAvailable: false }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.changes/ }))
    expect(screen.getByText("detail.journalUnavailable")).toBeInTheDocument()
    expect(screen.queryByText("detail.noChanges")).not.toBeInTheDocument()
  })

  describe("a run with no changed path to list", () => {
    const summary = (counts: Record<string, number>, over: object = {}) => ({
      changeSummary: {
        counts,
        eventCount: 5,
        overflowCount: 0,
        completeness: "complete",
        ...over,
      },
    })
    const open = async (over: Partial<UnifiedExecutionRow> = {}) => {
      render(<RunDetailPane row={row({ status: "done", ...over })} actions={makeActions()} />)
      await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.changes/ }))
    }
    const link = () => screen.queryByRole("link", { name: "detail.changesInConversation" })
    afterEach(() => {
      mockHostProfile = "desktop"
    })

    it("says nothing changed only when the capture was complete", async () => {
      detailState = { ...detailState, detail: emptyDetail(summary({})) }
      await open()
      expect(screen.getByText("detail.noChanges")).toBeInTheDocument()
      expect(screen.queryByText("detail.changesIncomplete")).not.toBeInTheDocument()
    })

    it("does not follow the gap warning with a claim that nothing changed", async () => {
      detailState = { ...detailState, detail: emptyDetail(summary({}, { overflowCount: 1 })) }
      await open()
      expect(screen.getByText("detail.changesIncomplete")).toBeInTheDocument()
      expect(screen.getByText("detail.changesUncertain")).toBeInTheDocument()
      expect(screen.queryByText("detail.noChanges")).not.toBeInTheDocument()
    })

    it("says a run nobody tracked, and one still going, cannot be judged", async () => {
      await open()
      expect(screen.getByText("detail.changesUntracked")).toBeInTheDocument()
    })

    it("waits for a run that is still going, by its live status", async () => {
      detailState = { ...detailState, run: { id: "run-1", status: "running" } }
      await open()
      expect(screen.getByText("detail.changesPending")).toBeInTheDocument()
    })

    it("counts the changes on a phone and leads to the files in the conversation", async () => {
      mockHostProfile = "mobile-companion"
      detailState = {
        ...detailState,
        run: { id: "exec-1", status: "completed", sessionId: "s-1" },
        detail: emptyDetail(summary({ created: 1, modified: 4 })),
      }
      await open()
      const counted = screen.getByTestId("run-changes-counted")
      expect(counted).toHaveTextContent(
        'detail.changeTimes:{"kind":"changeKind.created","count":1}'
      )
      expect(counted).toHaveTextContent(
        'detail.changeTimes:{"kind":"changeKind.modified","count":4}'
      )
      expect(within(counted).getByText("detail.changesUnnamed")).toBeInTheDocument()
      expect(link()).toHaveAttribute("href", "/remote-sessions?session=s-1&tab=changes&run=exec-1")
      expect(screen.queryByText("detail.noChanges")).not.toBeInTheDocument()
    })

    it.each([
      ["the run belongs to no conversation", "mobile-companion", undefined],
      ["this is the Host itself", "desktop", "s-1"],
    ])("offers no way there when %s", async (_case, profile, sessionId) => {
      mockHostProfile = profile
      detailState = {
        ...detailState,
        run: { id: "exec-1", status: "completed", sessionId },
        detail: emptyDetail(summary({ modified: 1 })),
      }
      await open({ sessionId: undefined })
      expect(screen.getByTestId("run-changes-counted")).toBeInTheDocument()
      expect(link()).not.toBeInTheDocument()
    })

    it("says it is loading, not that the journal is missing, while the Host answers", async () => {
      detailState = { ...detailState, journalAvailable: false, isLoading: true }
      await open()
      expect(screen.getByText("detail.loading")).toBeInTheDocument()
      expect(screen.queryByText("detail.journalUnavailable")).not.toBeInTheDocument()
    })
  })

  it("lists approvals with their outcome", async () => {
    detailState = {
      ...detailState,
      interrupts: [
        { id: "i1", runId: "run-1", title: "Run tests?", status: "denied", createdAt: Date.now() },
      ],
    }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.approvals/ }))
    expect(screen.getByText("Run tests?")).toBeInTheDocument()
    expect(screen.getByText("approvals.denied")).toBeInTheDocument()
  })

  it("hands approve / deny to the typed review form when the pending interrupt is a Squad review", async () => {
    detailState = {
      ...detailState,
      run: {
        id: "run-1",
        kind: "team",
        sourceId: "team-run-1",
        title: "t",
        status: "waiting_input",
        currentRevision: 3,
        startedAt: 1,
        updatedAt: 2,
        latestSnapshot: {
          runId: "run-1",
          revision: 3,
          status: "waiting_input",
          elapsedMs: 1,
          artifacts: [],
          allowedActions: ["approve", "deny", "stop", "open_details"],
          pendingInterrupt: { id: "i-budget", title: "Approval required", type: "squad_budget" },
        },
      } as never,
      interrupts: [
        {
          id: "i-budget",
          runId: "run-1",
          type: "squad_budget",
          reviewKind: "budget_extension",
          title: "Budget",
          status: "pending",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        } as never,
      ],
    }
    const dispatch = jest.fn().mockResolvedValue({ accepted: true })
    render(
      <RunDetailPane
        row={row({ allowedActions: ["approve", "deny", "stop", "open_details"] })}
        actions={makeActions({ dispatch })}
      />
    )
    expect(screen.queryByRole("button", { name: "actions.approve" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "actions.deny" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "actions.stop" })).toBeInTheDocument()
    await userEvent.setup().click(screen.getByTestId("squad-review-form"))
    expect(dispatch).toHaveBeenCalledWith(expect.anything(), "approve", {
      reviewDecision: { kind: "budget_extension", extraTokens: 5000 },
      reviewedRun: detailState.run,
    })
  })

  it("answers a pending delivery decision through its typed form, revise included", async () => {
    detailState = {
      ...detailState,
      run: {
        id: "run-1",
        kind: "delegation",
        sourceId: "deliver-1",
        title: "Deliver",
        status: "waiting_input",
        currentRevision: 6,
        startedAt: 1,
        updatedAt: 2,
        latestSnapshot: {
          runId: "run-1",
          revision: 6,
          status: "waiting_input",
          elapsedMs: 1,
          artifacts: [],
          allowedActions: ["approve", "deny", "stop", "open_details"],
          pendingInterrupt: { id: "delivery-decision:run-1:d:plan:0", title: "Plan" },
        },
      } as never,
      interrupts: [
        {
          id: "delivery-decision:run-1:d:plan:0",
          runId: "run-1",
          type: "delivery_decision",
          title: "Approve the plan for COG-7",
          status: "pending",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          deliveryDecision: {
            kind: "plan",
            subject: { kind: "delivery-plan", id: "d" },
            subjectRevision: "plan:1",
          },
        } as never,
      ],
    }
    const dispatch = jest.fn().mockResolvedValue({ accepted: true })
    render(
      <RunDetailPane
        row={row({
          kind: "delegation",
          allowedActions: ["approve", "deny", "stop", "open_details"],
        })}
        actions={makeActions({ dispatch })}
      />
    )
    expect(screen.queryByRole("button", { name: "actions.approve" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "actions.deny" })).not.toBeInTheDocument()
    const form = screen.getByRole("form", { name: "regionLabel" })
    expect(within(form).getByText("Approve the plan for COG-7")).toBeVisible()
    const user = userEvent.setup()
    await user.type(within(form).getByLabelText("kinds.plan.textLabel"), "Split step 2")
    await user.click(within(form).getByRole("button", { name: "kinds.plan.revise" }))
    expect(dispatch).toHaveBeenCalledWith(expect.anything(), "deny", {
      deliveryAnswer: { outcome: "revise", text: "Split step 2" },
      reviewedRun: detailState.run,
    })
  })

  it("hands approve / deny to the delegate review when a fusion run is parked on one", async () => {
    detailState = {
      ...detailState,
      run: {
        id: "run-9",
        kind: "fusion",
        sourceId: "run-9",
        title: "Delegation",
        status: "waiting_input",
        currentRevision: 4,
        startedAt: 1,
        updatedAt: 2,
        latestSnapshot: {
          runId: "run-9",
          revision: 4,
          status: "waiting_input",
          elapsedMs: 1,
          artifacts: [],
          allowedActions: ["approve", "deny", "stop", "open_details"],
          pendingInterrupt: { id: "fusion-approval-1", title: "Approval required" },
        },
      } as never,
      interrupts: [
        {
          id: "fusion-approval-1",
          runId: "run-9",
          type: "fusion_approval",
          title: "Router + Fusion approval",
          status: "pending",
          requestDigest: "d".repeat(64),
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        } as never,
      ],
    }
    const dispatch = jest.fn().mockResolvedValue({ accepted: true })
    render(
      <RunDetailPane
        row={row({
          kind: "fusion",
          runId: "run-9",
          allowedActions: ["approve", "deny", "stop", "open_details"],
        })}
        actions={makeActions({ dispatch })}
      />
    )
    expect(screen.getByTestId("delegate-review-pane")).toHaveTextContent(
      "pane:run-9:fusion-approval-1"
    )
    expect(screen.queryByRole("button", { name: "actions.approve" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "actions.deny" })).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByTestId("delegate-review-pane"))
    expect(dispatch).toHaveBeenCalledWith(expect.anything(), "approve", {
      reviewedRun: detailState.run,
    })
  })

  it("reviews a workflow step's delegate run on the workflow row it asked on", async () => {
    detailState = {
      ...detailState,
      run: {
        id: "execution:workflow:wf-1",
        kind: "workflow",
        sourceId: "wf-1",
        title: "Nightly fixer",
        status: "waiting_input",
        currentRevision: 3,
        startedAt: 1,
        updatedAt: 2,
        latestSnapshot: {
          runId: "execution:workflow:wf-1",
          revision: 3,
          status: "waiting_input",
          elapsedMs: 1,
          artifacts: [],
          allowedActions: ["approve", "deny", "stop", "open_details"],
          pendingInterrupt: { id: "fusion-approval-2", title: "scope_expansion" },
        },
      } as never,
      interrupts: [
        {
          id: "fusion-approval-2",
          runId: "execution:workflow:wf-1",
          type: "fusion_approval",
          title: "scope_expansion",
          status: "pending",
          subject: { kind: "scope_expansion", fusionRunId: "fusion-run-5" },
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        } as never,
      ],
    }
    const dispatch = jest.fn().mockResolvedValue({ accepted: true })
    render(
      <RunDetailPane
        row={row({
          kind: "workflow",
          runId: "execution:workflow:wf-1",
          allowedActions: ["approve", "deny", "stop", "open_details"],
        })}
        actions={makeActions({ dispatch })}
      />
    )
    // The review reads the FUSION run the interrupt names, and owns the verbs.
    expect(screen.getByTestId("delegate-review-pane")).toHaveTextContent(
      "pane:fusion-run-5:fusion-approval-2"
    )
    expect(screen.queryByRole("button", { name: "actions.approve" })).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByTestId("delegate-review-pane"))
    expect(dispatch).toHaveBeenCalledWith(expect.anything(), "approve", {
      reviewedRun: detailState.run,
    })
  })

  it("keeps a settled step's delegate record reviewable on its workflow row", () => {
    detailState = {
      ...detailState,
      interrupts: [
        {
          id: "fusion-approval-3",
          runId: "execution:workflow:wf-2",
          type: "fusion_approval",
          title: "workspace_apply",
          status: "approved",
          subject: { kind: "workspace_apply", fusionRunId: "fusion-run-6" },
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        } as never,
      ],
    }
    render(
      <RunDetailPane
        row={row({ kind: "workflow", runId: "execution:workflow:wf-2", status: "done" })}
        actions={makeActions()}
      />
    )
    expect(screen.getByTestId("delegate-review-pane")).toHaveTextContent("pane:fusion-run-6:none")
  })

  it("does not load delegate artifacts for a fusion row without a run id", () => {
    render(
      <RunDetailPane row={row({ kind: "fusion", runId: undefined })} actions={makeActions()} />
    )
    expect(screen.queryByTestId("delegate-review-pane")).not.toBeInTheDocument()
  })

  it("mounts no delegate review for a run of another kind", () => {
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    expect(screen.queryByTestId("delegate-review-pane")).not.toBeInTheDocument()
  })

  it("keeps the bare approve / deny for a pending interrupt that is not a Squad review", () => {
    detailState = {
      ...detailState,
      run: {
        id: "run-1",
        kind: "agent-turn",
        sourceId: "s",
        title: "t",
        status: "waiting_input",
        currentRevision: 3,
        startedAt: 1,
        updatedAt: 2,
        latestSnapshot: {
          runId: "run-1",
          revision: 3,
          status: "waiting_input",
          elapsedMs: 1,
          artifacts: [],
          allowedActions: ["approve", "deny", "open_details"],
          pendingInterrupt: { id: "i-tool", title: "Approval required", type: "tool_approval" },
        },
      } as never,
      interrupts: [
        {
          id: "i-tool",
          runId: "run-1",
          type: "tool_approval",
          title: "Run tests?",
          status: "pending",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        } as never,
      ],
    }
    render(
      <RunDetailPane
        row={row({ allowedActions: ["approve", "deny", "open_details"] })}
        actions={makeActions()}
      />
    )
    expect(screen.getByRole("button", { name: "actions.approve" })).toBeInTheDocument()
    expect(screen.queryByTestId("squad-review-form")).not.toBeInTheDocument()
  })

  it("reports the activity the rolling window dropped", async () => {
    detailState = {
      ...detailState,
      detail: emptyDetail({
        activities: [
          {
            id: "a1",
            kind: "tool",
            category: "command",
            status: "completed",
            label: "pnpm test",
            startedAt: 1,
          },
        ],
        omittedActivityCount: 7,
      }),
    }
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    await userEvent.setup().click(screen.getByRole("tab", { name: /tabs\.activity/ }))
    expect(screen.getByText("activityCategory.command")).toBeInTheDocument()
    expect(screen.getByText(/detail\.activityOmitted.*7/)).toBeInTheDocument()
  })

  it("explains why a legacy row has no controls", () => {
    render(
      <RunDetailPane
        row={row({ source: "legacy", allowedActions: undefined })}
        actions={makeActions()}
      />
    )
    expect(screen.getByText("detail.notJournalled")).toBeInTheDocument()
  })

  it("does not say a live turn's run cannot be controlled when it can (O10)", () => {
    render(
      <RunDetailPane
        row={row({ rowId: "broker:leg-1", source: "broker", nativeId: "leg-1" })}
        actions={makeActions()}
      />
    )
    expect(screen.queryByText("detail.notJournalled")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /stop/i })).toBeInTheDocument()
  })

  it("shows the run status in the overview", () => {
    render(<RunDetailPane row={row()} actions={makeActions()} />)
    const overview = screen.getByRole("tabpanel")
    expect(within(overview).getByText("status.running")).toBeInTheDocument()
  })
})

it("formats past start and completion timestamps as elapsed time", () => {
  render(
    <RunDetailPane
      row={row({ startedAt: 1_000, endedAt: 61_000, status: "done" })}
      actions={makeActions()}
    />
  )
  expect(screen.getAllByText(/5 minutes ago/).length).toBeGreaterThanOrEqual(2)
  expect(screen.queryByText(/Overdue/)).not.toBeInTheDocument()
})

test("mounts private acceptance history for the selected source run", () => {
  render(
    <RunDetailPane
      row={row({ runId: "origin-run", taskId: "source-task" })}
      actions={makeActions()}
    />
  )
  expect(screen.getByTestId("managed-desktop-results")).toHaveTextContent("origin-run:source-task")
  // ADR-0269 C8: the sandboxes the run's turn started, with their receipts.
  expect(screen.getByTestId("sandbox-run-receipts")).toHaveTextContent("origin-run")
})

describe("RunDetailPane steer outcome presentation (F06, T05)", () => {
  it("renders distinct queued, partial, delivered, unconfirmed, and degraded steer states", async () => {
    const dispatch = jest
      .fn()
      .mockResolvedValueOnce({
        accepted: false,
        reason: "steer_degraded",
        degradedReason: "store_failed",
      })
      .mockResolvedValueOnce({
        accepted: true,
        steerDelivery: { status: "queued", deliveredCount: 0, queuedCount: 2, totalTargets: 2 },
      })
      .mockResolvedValueOnce({
        accepted: true,
        steerDelivery: { status: "partial", deliveredCount: 1, queuedCount: 1, totalTargets: 2 },
      })
      .mockResolvedValueOnce({
        accepted: true,
        steerDelivery: { status: "delivered", deliveredCount: 2, queuedCount: 0, totalTargets: 2 },
      })
      .mockResolvedValueOnce({
        accepted: true,
      })

    render(
      <RunDetailPane
        row={row({ kind: "team", allowedActions: ["steer", "stop"] })}
        actions={makeActions({ dispatch })}
      />
    )
    const user = userEvent.setup()
    const input = screen.getByLabelText("actions.steerPlaceholder")

    // 1. Degraded: preserves typed input and shows reason
    await user.type(input, "keep me")
    await user.click(screen.getByRole("button", { name: "actions.steer" }))
    expect(input).toHaveValue("keep me")
    expect(screen.getByRole("status")).toHaveTextContent("outcome.steer_degraded")
    expect(screen.getByRole("status")).toHaveTextContent("degraded.store_failed")

    // 2. Queued: clears input and shows queued message (NOT delivered!)
    await user.click(screen.getByRole("button", { name: "actions.steer" }))
    expect(input).toHaveValue("")
    expect(screen.getByTestId("run-steer-status")).toHaveTextContent("outcome.steer_queued")

    // 3. Partial: shows partial count
    await user.type(input, "partial")
    await user.click(screen.getByRole("button", { name: "actions.steer" }))
    expect(screen.getByTestId("run-steer-status")).toHaveTextContent("outcome.steer_partial")

    // 4. Delivered: shows delivered
    await user.type(input, "live")
    await user.click(screen.getByRole("button", { name: "actions.steer" }))
    expect(screen.getByTestId("run-steer-status")).toHaveTextContent("outcome.steer_delivered")

    // 5. Remote host without steerDelivery: shows unconfirmed (Q2)
    await user.type(input, "older host")
    await user.click(screen.getByRole("button", { name: "actions.steer" }))
    expect(screen.getByTestId("run-steer-status")).toHaveTextContent("outcome.steer_unconfirmed")
  })

  it("matches hashed safeStableActivityId snapshots and forwards the raw interruptId on approve", async () => {
    const { safeStableActivityId } = await import("@/lib/execution/run-activity")
    const rawId = `tool-interrupt:execution:tool:${"a".repeat(36)}:${"b".repeat(36)}`
    const hashed = safeStableActivityId(rawId)
    expect(hashed).toMatch(/^opaque-/)
    detailState = {
      ...detailState,
      run: {
        id: "run-1",
        kind: "agent-turn",
        sourceId: "s",
        title: "Bot turn",
        status: "waiting",
        currentRevision: 3,
        startedAt: 1,
        updatedAt: 2,
        latestSnapshot: {
          runId: "run-1",
          revision: 3,
          status: "waiting",
          elapsedMs: 1,
          artifacts: [],
          allowedActions: ["approve", "deny", "open_details"],
          pendingInterrupt: { id: hashed, title: "Approval required", type: "tool_approval" },
        },
      } as never,
      interrupts: [
        {
          id: rawId,
          runId: "run-1",
          type: "tool_approval",
          title: "Approve Bash",
          status: "pending",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        } as never,
      ],
    }
    const dispatch = jest.fn().mockResolvedValue({ accepted: true })
    render(
      <RunDetailPane
        row={row({ allowedActions: ["approve", "deny", "open_details"] })}
        actions={makeActions({ dispatch })}
      />
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "actions.approve" }))
    expect(dispatch).toHaveBeenCalledWith(
      expect.anything(),
      "approve",
      expect.objectContaining({ interruptId: rawId })
    )
  })

  it("renders child agent-turn tool_approval cards on a Bot run and routes decisions to interrupt.runId", async () => {
    dispatchInterruptApproval.mockClear()
    const childRunId = "execution:tool:child-99"
    const childInterruptId = `tool-interrupt:${childRunId}:req-99`
    detailState = {
      ...detailState,
      run: {
        id: "run_bot_1",
        kind: "bot",
        sourceId: "install_1",
        title: "Coding Bot",
        status: "running",
        currentRevision: 2,
        startedAt: 1,
        updatedAt: 2,
        latestSnapshot: {
          runId: "run_bot_1",
          revision: 2,
          status: "running",
          elapsedMs: 1,
          artifacts: [],
          allowedActions: ["stop", "open_details"],
        },
      } as never,
      interrupts: [
        {
          id: childInterruptId,
          runId: childRunId,
          type: "tool_approval",
          title: "Approve Bash (workspace change)",
          toolName: "Bash",
          status: "pending",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        } as never,
      ],
    }
    const dispatch = jest.fn().mockResolvedValue({ accepted: true })
    render(
      <RunDetailPane
        row={row({
          rowId: "journal:run_bot_1",
          runId: "run_bot_1",
          kind: "bot",
          allowedActions: ["stop", "open_details"],
        })}
        actions={makeActions({ dispatch })}
      />
    )
    const card = screen.getByTestId(`child-tool-approval-${childInterruptId}`)
    expect(within(card).getByText("Approve Bash (workspace change)")).toBeInTheDocument()
    await userEvent.setup().click(within(card).getByRole("button", { name: "actions.approve" }))
    expect(dispatchInterruptApproval).toHaveBeenCalledWith({
      runId: childRunId,
      interruptId: childInterruptId,
      action: "approve",
      surface: "cockpit",
      hostProfile: "desktop",
    })
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe("seen work", () => {
  it("marks a finished workflow run as seen, and no run that still works", () => {
    acknowledgeRuns.mockClear()
    detailState.run = { id: "execution:workflow:w1", kind: "workflow" }
    const { rerender } = render(<RunDetailPane row={row()} actions={makeActions()} />)
    expect(acknowledgeRuns).not.toHaveBeenCalled()
    detailState = { ...detailState, run: { ...(detailState.run as object), endedAt: 5 } }
    rerender(<RunDetailPane row={row()} actions={makeActions()} />)
    expect(acknowledgeRuns).toHaveBeenCalledWith(["workflow:w1"])
  })
})
