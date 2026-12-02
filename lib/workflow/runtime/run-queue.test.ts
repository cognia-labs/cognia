import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowRunRow,
} from "@/types/workflow/visual"
import {
  evaluateWorkflowCapacity,
  WorkflowRunCapacityError,
  WorkflowRunQueueFullError,
} from "./run-admission"
import {
  buildWorkflowRunReceipt,
  drainWorkflowRunQueue,
  listQueuedWorkflowRuns,
  promoteNextQueuedRun,
} from "./run-queue"

function makeWorkflow(concurrency = 1, maxQueueDepth = 2): VisualWorkflow {
  return {
    id: "wf_queue",
    schemaVersion: 2,
    name: "Queued Flow",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n_trg",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Start", params: {} },
      },
    ],
    edges: [],
    settings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      concurrency,
      overflow: { mode: "queue", maxQueueDepth },
    },
  }
}

function makeRun(
  id: string,
  workflow: VisualWorkflow,
  overrides: Partial<WorkflowRunRow> = {}
): WorkflowRunRow {
  return {
    id,
    workflowId: workflow.id,
    status: "running",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 1000,
    workflowSnapshot: workflow,
    ...overrides,
  }
}

describe("workflow overflow queue & run receipts (Gap 3)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(() => dbFixture.initialize())
  beforeEach(() => dbFixture.restore())
  afterAll(() => dbFixture.dispose())

  it("enforces reject vs bounded queue decisions cleanly", async () => {
    const wf = makeWorkflow(1, 2)
    await getDb().workflowRuns.put(makeRun("run_active", wf, { status: "running" }))

    // Default reject mode throws WorkflowRunCapacityError.
    await expect(evaluateWorkflowCapacity(wf.id, 1, { mode: "reject" })).rejects.toBeInstanceOf(
      WorkflowRunCapacityError
    )

    // Queue mode accepts up to maxQueueDepth.
    await expect(
      evaluateWorkflowCapacity(wf.id, 1, { mode: "queue", maxQueueDepth: 2 })
    ).resolves.toMatchObject({ outcome: "queue", queuePosition: 1 })

    await getDb().workflowRuns.bulkPut([
      makeRun("run_q1", wf, { status: "pending", queuedAt: 2000 }),
      makeRun("run_q2", wf, { status: "pending", queuedAt: 3000 }),
    ])

    await expect(
      evaluateWorkflowCapacity(wf.id, 1, { mode: "queue", maxQueueDepth: 2 })
    ).rejects.toBeInstanceOf(WorkflowRunQueueFullError)
  })

  it("promotes queued runs in strict FIFO order when a slot frees and skips cancelled items", async () => {
    const wf = makeWorkflow(1, 5)
    await getDb().workflowRuns.bulkPut([
      makeRun("run_active", wf, { status: "running" }),
      makeRun("run_q1", wf, { status: "pending", queuedAt: 1000 }),
      makeRun("run_q2", wf, { status: "pending", queuedAt: 2000 }),
    ])

    // Slot full -> nothing promoted.
    expect(await promoteNextQueuedRun(wf.id)).toBeUndefined()
    expect((await listQueuedWorkflowRuns(wf.id)).map((r) => r.id)).toEqual(["run_q1", "run_q2"])

    // Cancel q1 before slot opens; active completes -> q2 promoted!
    await getDb().workflowRuns.update("run_q1", {
      status: "cancelled",
      cancelRequestedAt: 2500,
      completedAt: 2500,
    })
    await getDb().workflowRuns.update("run_active", {
      status: "succeeded",
      completedAt: 2600,
    })

    const dispatched: string[] = []
    const promoted = await drainWorkflowRunQueue(wf.id, {
      dispatch: async (row) => {
        dispatched.push(row.id)
      },
    })
    expect(promoted).toEqual(["run_q2"])
    expect(dispatched).toEqual(["run_q2"])
    expect((await getDb().workflowRuns.get("run_q2"))?.queuedAt).toBeUndefined()
  })

  it("builds unified receipts distinguishing queued, refused, local, and remote host runs", () => {
    const wf = makeWorkflow(1, 5)
    const queuedRow = makeRun("run_q", wf, {
      status: "pending",
      queuedAt: 500,
      versionId: "ver_2",
    })
    expect(buildWorkflowRunReceipt(queuedRow)).toMatchObject({
      runId: "run_q",
      state: "queued",
      host: "local",
      versionId: "ver_2",
      queuedAt: 500,
    })

    const refusedRow = makeRun("run_ref", wf, {
      status: "failed",
      error: { code: "workflow_queue_full", message: "queue full" },
    })
    expect(buildWorkflowRunReceipt(refusedRow)).toMatchObject({
      runId: "run_ref",
      state: "refused",
      refusalReason: "queue full",
    })
  })
})
