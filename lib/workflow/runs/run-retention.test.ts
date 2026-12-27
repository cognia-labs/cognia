import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import {
  DEFAULT_FAILURE_DETAIL_RETENTION_DAYS,
  DEFAULT_SUCCESS_SUMMARY_RETENTION_DAYS,
  pruneWorkflowRunHistoryTiered,
  resolveWorkflowRetentionPolicy,
} from "./run-retention"

const DAY = 24 * 60 * 60 * 1000

function makeRun(
  id: string,
  workflow: VisualWorkflow,
  overrides: Partial<WorkflowRunRow>
): WorkflowRunRow {
  return {
    id,
    workflowId: workflow.id,
    status: "succeeded",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 1,
    workflowSnapshot: workflow,
    ...overrides,
  }
}

describe("pruneWorkflowRunHistoryTiered (Gap 4)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(() => dbFixture.initialize())
  beforeEach(() => dbFixture.restore())
  afterAll(() => dbFixture.dispose())

  it("retains succeeded details 30d and failed details 90d by default, honoring workflow overrides", async () => {
    const now = 200 * DAY
    const defaultWf = await createWorkflow({ name: "Default Retention" })
    const customWf = await createWorkflow({
      name: "Short Retention",
      settings: {
        ...DEFAULT_WORKFLOW_SETTINGS,
        retention: { successSummaryDays: 7, failureDetailDays: 14 },
      },
    })
    expect(resolveWorkflowRetentionPolicy(defaultWf)).toEqual({
      successSummaryDays: DEFAULT_SUCCESS_SUMMARY_RETENTION_DAYS,
      failureDetailDays: DEFAULT_FAILURE_DETAIL_RETENTION_DAYS,
    })
    expect(resolveWorkflowRetentionPolicy(customWf)).toEqual({
      successSummaryDays: 7,
      failureDetailDays: 14,
    })

    await getDb().workflowRuns.bulkPut([
      // Default wf: 40d old succeeded -> PRUNE (> 30d)
      makeRun("r_ok_old", defaultWf, { status: "succeeded", completedAt: now - 40 * DAY }),
      // Default wf: 40d old failed -> KEEP (< 90d)
      makeRun("r_fail_mid", defaultWf, { status: "failed", completedAt: now - 40 * DAY }),
      // Default wf: 95d old failed -> PRUNE (> 90d)
      makeRun("r_fail_old", defaultWf, { status: "failed", completedAt: now - 95 * DAY }),
      // Custom wf: 10d old succeeded -> PRUNE (> 7d override)
      makeRun("r_custom_ok", customWf, { status: "succeeded", completedAt: now - 10 * DAY }),
      // Active running run -> NEVER prune
      makeRun("r_active", defaultWf, { status: "running", completedAt: undefined }),
      // Old run with pending waitpoint -> NEVER prune
      makeRun("r_waitpoint", defaultWf, { status: "succeeded", completedAt: now - 120 * DAY }),
    ])

    await getDb().workflowWaitpoints.put({
      id: "wp_guard",
      kind: "approval",
      status: "pending",
      runId: "r_waitpoint",
      workflowId: defaultWf.id,
      stepId: "s1",
      key: "approval:r_waitpoint:s1",
      createdAt: now - 120 * DAY,
      notBefore: now - 120 * DAY,
      updatedAt: now - 120 * DAY,
    })

    const runIds = [
      "r_ok_old",
      "r_fail_mid",
      "r_fail_old",
      "r_custom_ok",
      "r_active",
      "r_waitpoint",
    ]
    await getDb().workflowRunEvents.bulkPut(
      runIds.map((runId, idx) => ({
        id: `ev_${idx}`,
        runId,
        sequence: 1,
        ts: now - 100 * DAY,
        type: "step_completed" as const,
        stepId: "s1",
        payload: { output: { ok: true } },
      }))
    )

    const result = await pruneWorkflowRunHistoryTiered(now)
    expect(result).toEqual({ prunedRuns: 3, removedEvents: 3 })

    // Pruned runs keep their summary row and carry explicit pruning metadata.
    expect(await getDb().workflowRuns.get("r_ok_old")).toMatchObject({
      prunedAt: now,
      prunedTier: "success-summary",
      prunedEventCount: 1,
    })
    expect(await getDb().workflowRuns.get("r_fail_old")).toMatchObject({
      prunedAt: now,
      prunedTier: "failure-detail",
      prunedEventCount: 1,
    })
    expect(await getDb().workflowRuns.get("r_custom_ok")).toMatchObject({
      prunedAt: now,
      prunedTier: "success-summary",
      prunedEventCount: 1,
    })

    // Mid-age failed run, active run, and pending-waitpoint run keep their events.
    expect(await getDb().workflowRunEvents.where("runId").equals("r_fail_mid").count()).toBe(1)
    expect(await getDb().workflowRunEvents.where("runId").equals("r_active").count()).toBe(1)
    expect(await getDb().workflowRunEvents.where("runId").equals("r_waitpoint").count()).toBe(1)

    // Idempotent second sweep does not re-prune.
    expect(await pruneWorkflowRunHistoryTiered(now + DAY)).toEqual({
      prunedRuns: 0,
      removedEvents: 0,
    })
  })

  it("keeps the log when the note that it is gone cannot be written (WF65)", async () => {
    const now = 200 * DAY
    const workflow = await createWorkflow({ name: "Interrupted cleanup" })
    await getDb().workflowRuns.put(
      makeRun("r_ok_old", workflow, { status: "succeeded", completedAt: now - 40 * DAY })
    )
    await getDb().workflowRunEvents.put({
      id: "evt_old",
      runId: "r_ok_old",
      sequence: 1,
      ts: now - 40 * DAY,
      type: "step_completed",
    })
    const fail = () => {
      throw new Error("disk full")
    }
    getDb().workflowRuns.hook("updating", fail)
    try {
      await expect(pruneWorkflowRunHistoryTiered(now)).rejects.toThrow("disk full")
    } finally {
      getDb().workflowRuns.hook("updating").unsubscribe(fail)
    }
    expect(await getDb().workflowRunEvents.count()).toBe(1)
    expect((await getDb().workflowRuns.get("r_ok_old"))?.prunedAt).toBeUndefined()

    expect(await pruneWorkflowRunHistoryTiered(now)).toEqual({ prunedRuns: 1, removedEvents: 1 })
  })
})
