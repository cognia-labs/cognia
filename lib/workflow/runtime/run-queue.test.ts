jest.mock("./run-admission", () => {
  const actual = jest.requireActual("./run-admission")
  return {
    ...actual,
    countWorkflowRunCapacity: jest.fn(actual.countWorkflowRunCapacity),
  }
})

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import {
  countWorkflowRunCapacity,
  evaluateWorkflowCapacity,
  WorkflowRunCapacityError,
  WorkflowRunQueueFullError,
} from "./run-admission"
import {
  buildWorkflowRunReceipt,
  drainWorkflowRunQueue,
  failUnstartedWorkflowRun,
  listQueuedWorkflowRuns,
  promoteNextQueuedRun,
  WORKFLOW_DISPATCH_FAILED_CODE,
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

async function waitForRun(
  runId: string,
  done: (row: WorkflowRunRow) => boolean,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const row = await getDb().workflowRuns.get(runId)
    if (row && done(row)) return
    if (Date.now() > deadline) throw new Error(`run ${runId} never settled: ${JSON.stringify(row)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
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

  it("reads the waiting runs, which carry their workflow, once per promotion", async () => {
    const workflow = makeWorkflow(1, 10)
    const db = getDb()
    await db.workflowRuns.bulkPut(
      Array.from({ length: 5 }, (_, i) =>
        makeRun(`r${i}`, workflow, { status: "pending", queuedAt: i + 1 })
      )
    )
    let read = 0
    const count = (row: WorkflowRunRow) => ((read += 1), row)
    db.workflowRuns.hook("reading", count)
    try {
      expect((await promoteNextQueuedRun(workflow.id))?.id).toBe("r0")
      expect(read).toBe(5)
      // The slot is taken: the next one waits.
      expect(await promoteNextQueuedRun(workflow.id)).toBeUndefined()
    } finally {
      db.workflowRuns.hook("reading").unsubscribe(count)
    }
  })

  it("leaves the queued runs of another device in its queue", async () => {
    const wf = makeWorkflow(1, 5)
    await getDb().workflowRuns.bulkPut([
      makeRun("run_theirs", wf, { status: "pending", queuedAt: 1 }),
      makeRun("run_ours", wf, { status: "pending", queuedAt: 2, startedOnDeviceId: "here" }),
    ])
    const ours = (row: WorkflowRunRow) => row.startedOnDeviceId === "here"
    expect((await promoteNextQueuedRun(wf.id, ours))?.id).toBe("run_ours")
    expect((await getDb().workflowRuns.get("run_theirs"))?.queuedAt).toBe(1)
  })

  it("looks again when a slot opens while a drain is already running", async () => {
    const wf = makeWorkflow(1, 5)
    await getDb().workflowRuns.bulkPut([
      makeRun("run_finished", wf, { status: "succeeded", completedAt: 2000 }),
      makeRun("run_q1", wf, { status: "pending", queuedAt: 1000 }),
    ])
    const dispatch = async () => undefined
    // The running drain's capacity check read the pool before the finished
    // run's terminal write landed…
    jest.mocked(countWorkflowRunCapacity).mockResolvedValueOnce({ active: 1, queued: 1 })
    const first = drainWorkflowRunQueue(wf.id, { dispatch })
    // …and that run's own drain arrives while the first is still going.
    expect(await drainWorkflowRunQueue(wf.id, { dispatch })).toEqual([])
    expect(await first).toEqual(["run_q1"])
    expect((await getDb().workflowRuns.get("run_q1"))?.queuedAt).toBeUndefined()
  })

  it("fails a promoted run whose dispatch threw, freeing its slot for the next one", async () => {
    const wf = makeWorkflow(1, 5)
    await getDb().workflowRuns.bulkPut([
      makeRun("run_q1", wf, { status: "pending", queuedAt: 1000 }),
      makeRun("run_q2", wf, { status: "pending", queuedAt: 2000 }),
    ])
    const dispatch = jest.fn(async (row: WorkflowRunRow) => {
      if (row.id === "run_q1") throw new Error("module failed to load")
      // The runner admits run_q2.
      await getDb().workflowRuns.update(row.id, { status: "running" })
    })
    expect(await drainWorkflowRunQueue(wf.id, { dispatch })).toEqual(["run_q1"])

    await waitForRun("run_q2", (row) => row.status === "running")
    expect(await getDb().workflowRuns.get("run_q1")).toMatchObject({
      status: "failed",
      error: {
        code: WORKFLOW_DISPATCH_FAILED_CODE,
        message: "Queued run could not be started: module failed to load",
      },
    })
    expect(dispatch.mock.calls.map(([row]) => row.id)).toEqual(["run_q1", "run_q2"])
  })

  it("fails a promoted run its dispatch returned from without admitting", async () => {
    const wf = makeWorkflow(1, 5)
    await getDb().workflowRuns.put(makeRun("run_q1", wf, { status: "pending", queuedAt: 1000 }))
    // e.g. the runner refused the snapshot and wrote nothing.
    await drainWorkflowRunQueue(wf.id, { dispatch: async () => ({ status: "failed" }) })
    await waitForRun("run_q1", (row) => row.status === "failed")
    expect((await getDb().workflowRuns.get("run_q1"))?.error?.message).toBe(
      "Queued run could not be started: the runner did not start it"
    )
  })

  it("leaves runs that are live, leased elsewhere or already past pending alone", async () => {
    const wf = makeWorkflow(1, 5)
    await getDb().workflowRuns.bulkPut([
      makeRun("run_running", wf, { status: "running" }),
      makeRun("run_leased", wf, {
        status: "pending",
        lease: { ownerId: "other-executor", claimedAt: 1, expiresAt: Date.now() + 60_000 },
      }),
      makeRun("run_done", wf, { status: "succeeded", completedAt: 5 }),
    ])
    const error = { code: "x", message: "y" }
    expect(
      await failUnstartedWorkflowRun("run_running", error, { onlyPending: true })
    ).toBeUndefined()
    expect(await failUnstartedWorkflowRun("run_leased", error)).toBeUndefined()
    expect(await failUnstartedWorkflowRun("run_done", error)).toBeUndefined()
    expect(await failUnstartedWorkflowRun("run_missing", error)).toBeUndefined()
    // Without `onlyPending`, an unstarted running row (a boot replay) is failed.
    expect(await failUnstartedWorkflowRun("run_running", error)).toMatchObject({
      status: "failed",
      error,
    })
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

  it("settles the owning workflowInvocation when an unstarted formal run fails (WTA-13, WT-01)", async () => {
    const wf = makeWorkflow(1, 5)
    await getDb().workflowInvocations.put({
      id: "inv_fail",
      accountId: "acc_1",
      versionId: "ver_1",
      deploymentId: "dep_1",
      deploymentRevision: 1,
      entrypoint: "http",
      caller: "app:app_q:release:rel_1",
      runId: "run_unstarted_formal",
      status: "admitted",
      createdAt: 100,
      updatedAt: 100,
    })
    await getDb().workflowRuns.put(
      makeRun("run_unstarted_formal", wf, {
        status: "pending",
        executionBinding: {
          invocationId: "inv_fail",
          versionId: "ver_1",
          deploymentId: "dep_1",
          deploymentRevision: 1,
          entrypoint: "http",
          caller: "app:app_q:release:rel_1",
        },
      })
    )

    const failed = await failUnstartedWorkflowRun("run_unstarted_formal", {
      code: WORKFLOW_DISPATCH_FAILED_CODE,
      message: "dispatch boom",
    })
    expect(failed?.status).toBe("failed")
    expect((await getDb().workflowInvocations.get("inv_fail"))?.status).toBe("completed")
    const events = await getDb()
      .workflowRunEvents.where("runId")
      .equals("run_unstarted_formal")
      .toArray()
    expect(events.map((e) => e.type)).toEqual(["run_failed"])
  })
})
