jest.mock("./companion-run-events", () => ({ notifyCompanionsOfRunState: jest.fn() }))
const mockCancelPlaced = jest.fn<Promise<unknown>, [{ id: string }]>()
jest.mock("@/lib/workflow/apps/app-run-placement", () => ({
  ...jest.requireActual<typeof import("@/lib/workflow/apps/app-run-placement")>(
    "@/lib/workflow/apps/app-run-placement"
  ),
  cancelPlacedWorkflowAppRun: (invocation: { id: string }) => mockCancelPlaced(invocation),
}))

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { enqueueHostDispatch } from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { WorkflowAppRunHostUnavailableError } from "@/lib/workflow/apps/app-run-placement"
import type {
  WorkflowDeployment,
  WorkflowInvocation,
} from "@cognia/plugin-contract/types/workflow/deployment"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

import { registerRun, unregisterRun } from "./run-cancel-registry"
import { stopWorkflowRuns } from "./stop-workflow-runs"

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  mockCancelPlaced.mockReset().mockResolvedValue({ cancelled: true })
})

const run = (id: string, status: WorkflowRunRow["status"], workflowId = "wf_gone") =>
  ({
    id,
    workflowId,
    status,
    triggerKind: "trigger.manual",
    startedAt: 1,
    workflowSnapshot: {},
  }) as WorkflowRunRow

it("stops what is queued, waiting and running, and no run of another workflow", async () => {
  await getDb().workflowRuns.bulkPut([
    run("queued", "pending"),
    run("waiting", "waiting"),
    run("live", "running"),
    run("done", "succeeded"),
    run("other", "running", "wf_other"),
  ])
  const controller = new AbortController()
  registerRun("live", controller)
  try {
    await stopWorkflowRuns("wf_gone", "The workflow was deleted")
  } finally {
    unregisterRun("live")
  }
  const status = async (id: string) => (await getDb().workflowRuns.get(id))?.status
  expect(await Promise.all(["queued", "waiting", "done", "other"].map(status))).toEqual([
    "cancelled",
    "cancelled",
    "succeeded",
    "running",
  ])
  // Its own driver commits the end, after the steps in flight have stopped.
  expect(controller.signal.aborted).toBe(true)
  expect(await getDb().workflowRuns.get("live")).toMatchObject({
    status: "running",
    cancelRequestedAt: expect.any(Number),
  })
})

it("withdraws trigger events no other Host has taken yet", async () => {
  const handOff = (idempotencyKey: string, workflowId: string) =>
    enqueueHostDispatch({
      accountId: getActiveAccountId(),
      domain: "schedule-handoff",
      targetRef: "host_b",
      kind: "workflow.trigger",
      payload: { deploymentId: "d", trigger: { workflowId } },
      idempotencyKey,
    })
  const [mine, foreign] = [await handOff("a", "wf_gone"), await handOff("b", "wf_other")]
  await stopWorkflowRuns("wf_gone", "The workflow was deleted")
  const status = async (id: string) => (await getDb().hostDispatchQueue.get(id))?.status
  expect([await status(mine.id), await status(foreign.id)]).toEqual(["cancelled", "pending"])
})

describe("App runs placed on another Host", () => {
  const invocation = (id: string, deploymentId: string, state: "accepted" | "settled") =>
    ({
      id,
      accountId: getActiveAccountId(),
      entrypoint: "portal",
      caller: id,
      deploymentId,
      deploymentRevision: 1,
      versionId: "v",
      runId: `run_${id}`,
      status: "admitted",
      placement: { hostRef: "host_b", dispatchId: `job_${id}`, state, remoteRunId: `far_${id}` },
      createdAt: 1,
      updatedAt: 1,
    }) as WorkflowInvocation

  beforeEach(async () => {
    await getDb().workflowDeployments.put({
      id: "d_gone",
      accountId: getActiveAccountId(),
      workflowId: "wf_gone",
      environment: "production",
      versionId: "v",
      revision: 1,
      status: "disabled",
      createdAt: 1,
      updatedAt: 1,
    } satisfies WorkflowDeployment)
    await getDb().workflowInvocations.bulkPut([
      invocation("going", "d_gone", "accepted"),
      invocation("ended", "d_gone", "settled"),
      invocation("other", "d_other", "accepted"),
    ])
  })

  it("are cancelled there", async () => {
    await stopWorkflowRuns("wf_gone", "The workflow was deleted")
    expect(mockCancelPlaced.mock.calls.map(([{ id }]) => id)).toEqual(["going"])
    expect(await getDb().hostDispatchQueue.count()).toBe(0)
  })

  it("are cancelled through the queue when that Host is out of reach", async () => {
    mockCancelPlaced.mockRejectedValue(new WorkflowAppRunHostUnavailableError())
    await stopWorkflowRuns("wf_gone", "The workflow was deleted")
    expect(await getDb().hostDispatchQueue.toArray()).toEqual([
      expect.objectContaining({
        kind: "workflow.app-run.cancel",
        targetRef: "host_b",
        payload: { invocationId: "going", runId: "far_going" },
      }),
    ])
  })

  it("say why one could not be stopped, after stopping the rest", async () => {
    await getDb().workflowInvocations.put(invocation("second", "d_gone", "accepted"))
    mockCancelPlaced.mockImplementation(async ({ id }) => {
      if (id === "going") throw new Error("ledger closed")
    })
    await expect(stopWorkflowRuns("wf_gone", "deleted")).rejects.toThrow("ledger closed")
    expect(mockCancelPlaced).toHaveBeenCalledTimes(2)
  })
})
