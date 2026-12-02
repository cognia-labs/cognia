import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import {
  computeApprovalUrgency,
  listWorkflowApprovalRecords,
  summarizeWorkflowApprovals,
} from "./approval-operations"

describe("approval-operations (Gap 6 Phase 1)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(() => dbFixture.initialize())
  beforeEach(() => dbFixture.restore())
  afterAll(() => dbFixture.dispose())

  it("joins workflow names, computes urgency, sorts pending by deadline, and supports filters", async () => {
    const now = 1_000_000_000
    const wfA = await createWorkflow({ name: "Deploy Pipeline" })
    const wfB = await createWorkflow({ name: "Invoice Review" })

    await getDb().workflowWaitpoints.bulkPut([
      {
        id: "apr_late",
        kind: "approval",
        status: "pending",
        runId: "run_1",
        workflowId: wfA.id,
        stepId: "step_deploy",
        key: "approval:run_1:step_deploy",
        title: "Approve production deploy",
        createdAt: now - 10_000,
        notBefore: now - 10_000,
        expiresAt: now + 5 * 60 * 60 * 1000,
        updatedAt: now - 10_000,
      },
      {
        id: "apr_urgent",
        kind: "risk_gate",
        status: "pending",
        runId: "run_2",
        workflowId: wfB.id,
        stepId: "step_pay",
        key: "approval:run_2:step_pay",
        title: "High-risk payout",
        message: "Wire $5,000",
        createdAt: now - 5_000,
        notBefore: now - 5_000,
        expiresAt: now + 15 * 60 * 1000,
        updatedAt: now - 5_000,
      },
      {
        id: "apr_done",
        kind: "approval",
        status: "resolved",
        runId: "run_3",
        workflowId: wfA.id,
        stepId: "step_old",
        key: "approval:run_3:step_old",
        title: "Earlier approval",
        createdAt: now - 60_000,
        notBefore: now - 60_000,
        updatedAt: now - 30_000,
        resolution: { outcome: "approved", respondedBy: "alice", resolvedAt: now - 30_000 },
      },
      {
        id: "ev_ignore",
        kind: "event_wait",
        status: "pending",
        runId: "run_4",
        workflowId: wfA.id,
        stepId: "step_ev",
        key: "event:foo",
        createdAt: now - 1_000,
        notBefore: now - 1_000,
        updatedAt: now - 1_000,
      },
    ])

    const all = await listWorkflowApprovalRecords({}, now)
    expect(all.map((r) => r.id)).toEqual(["apr_urgent", "apr_late", "apr_done"])
    expect(all[0]).toMatchObject({
      workflowName: "Invoice Review",
      kind: "risk_gate",
      urgency: "expiring-soon",
    })
    expect(all[1]).toMatchObject({
      workflowName: "Deploy Pipeline",
      urgency: "normal",
    })

    expect(summarizeWorkflowApprovals(all, now)).toEqual({
      pending: 2,
      expiringSoon: 1,
      riskGates: 1,
      decidedToday: 1,
    })

    const onlyRisk = await listWorkflowApprovalRecords(
      { kind: "risk_gate", status: "pending" },
      now
    )
    expect(onlyRisk.map((r) => r.id)).toEqual(["apr_urgent"])

    const bySearch = await listWorkflowApprovalRecords({ query: "Wire $5,000" }, now)
    expect(bySearch.map((r) => r.id)).toEqual(["apr_urgent"])

    const byWorkflow = await listWorkflowApprovalRecords({ workflowId: wfA.id }, now)
    expect(byWorkflow.map((r) => r.id)).toEqual(["apr_late", "apr_done"])
  })

  it("classifies expired pending deadlines distinctly", () => {
    expect(computeApprovalUrgency("pending", 1000, 1000)).toBe("expired")
    expect(computeApprovalUrgency("pending", undefined, 1000)).toBe("normal")
    expect(computeApprovalUrgency("resolved", 500, 1000)).toBe("none")
  })
})
