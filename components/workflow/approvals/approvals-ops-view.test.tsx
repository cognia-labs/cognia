import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}))

jest.mock("./workflow-targets", () => ({
  RefusedTargets: () => <div data-testid="refused-targets" />,
}))

import { toast } from "sonner"
import { WorkflowApprovalsOpsView } from "./approvals-ops-view"

const messages = {
  workflows: {
    approvals: {
      title: "Workflow Approvals",
      subtitle: "Review pending and decided approvals across workflows",
      backToWorkflows: "Workflows",
      kpi: {
        pending: "Pending",
        expiringSoon: "Expiring soon",
        riskGates: "Risk gates",
        decidedToday: "Decided today",
      },
      filters: {
        search: "Search approvals",
        searchPlaceholder: "Search by workflow, step, title…",
        allStatuses: "All statuses",
        allKinds: "All kinds",
        allWorkflows: "All workflows",
      },
      status: {
        pending: "Pending",
        resolved: "Approved",
        rejected: "Rejected",
        timed_out: "Timed out",
        cancelled: "Cancelled",
      },
      kind: {
        approval: "Approval",
        risk_gate: "Risk gate",
      },
      urgency: {
        expired: "Expired",
        expiringSoon: "Expiring soon",
      },
      rowMeta: "{workflow} · {step} · {requestedAt}",
      expiresAt: "Due {date}",
      resolvedMeta: "{outcome} by {actor}",
      systemActor: "system",
      actions: {
        approve: "Approve",
        reject: "Reject",
        openRun: "Open run",
      },
      toast: {
        approved: "Approval recorded",
        rejected: "Rejection recorded",
        expired: "Approval expired",
        alreadyDecided: "Already decided",
        notFound: "Approval not found",
        failed: "Decision failed",
      },
      empty: {
        title: "No matching approvals",
        description: "Pending workflow approvals appear here.",
      },
    },
  },
}

describe("WorkflowApprovalsOpsView (Gap 6 Phase 1)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(() => dbFixture.initialize())
  beforeEach(async () => {
    await dbFixture.restore()
    jest.clearAllMocks()
  })
  afterAll(() => dbFixture.dispose())

  it("lists pending approvals across workflows, filters by search, and approves inline", async () => {
    const wfA = await createWorkflow({ name: "Release Flow" })
    const wfB = await createWorkflow({ name: "Billing Flow" })
    const now = Date.now()
    const message = "diff --git a/example b/example\n  original\n".repeat(4000) + "END OF DIFF"

    await getDb().workflowWaitpoints.bulkPut([
      {
        id: "apr_release",
        kind: "approval",
        status: "pending",
        runId: "run_a",
        workflowId: wfA.id,
        stepId: "step_ship",
        key: "approval:run_a:step_ship",
        title: "Ship v2.0",
        message,
        createdAt: now - 5_000,
        notBefore: now - 5_000,
        expiresAt: now + 30 * 60 * 1000,
        updatedAt: now - 5_000,
      },
      {
        id: "apr_bill",
        kind: "risk_gate",
        status: "pending",
        runId: "run_b",
        workflowId: wfB.id,
        stepId: "step_charge",
        key: "approval:run_b:step_charge",
        title: "Charge customer",
        createdAt: now - 2_000,
        notBefore: now - 2_000,
        updatedAt: now - 2_000,
      },
    ])

    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <WorkflowApprovalsOpsView />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByTestId("approval-row-apr_release")).toBeInTheDocument())
    const review = screen.queryByRole("region", { name: "Ship v2.0" })
    expect(review).toHaveAttribute("tabindex", "0")
    expect(review).toHaveClass("overflow-auto", "whitespace-pre-wrap")
    expect(review?.textContent).toBe(message)
    expect(screen.getByTestId("approval-row-apr_bill")).toBeInTheDocument()
    expect(screen.getByTestId("approvals-kpi-pending")).toHaveTextContent("2")
    expect(screen.getByTestId("approvals-kpi-risk")).toHaveTextContent("1")
    expect(screen.getByTestId("refused-targets")).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("approvals-search"), { target: { value: "Ship v2.0" } })
    expect(screen.getByTestId("approval-row-apr_release")).toBeInTheDocument()
    expect(screen.queryByTestId("approval-row-apr_bill")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("approval-approve-apr_release"))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Approval recorded"))
    expect((await getDb().workflowWaitpoints.get("apr_release"))?.status).toBe("resolved")
  })
})
