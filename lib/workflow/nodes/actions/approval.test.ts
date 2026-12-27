/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
const mockNotifyRequested = jest.fn(async (..._a: unknown[]) => undefined)
const mockNotifyResolved = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("@/lib/workflow/runtime/approval-notify", () => ({
  notifyApprovalRequested: (...a: unknown[]) => mockNotifyRequested(...a),
  notifyApprovalResolved: (...a: unknown[]) => mockNotifyResolved(...a),
}))

const mockListRunEvents = jest.fn(async (..._a: unknown[]): Promise<unknown[]> => [])
const mockAppendEvent = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("@/lib/workflow/runtime/event-log", () => ({
  listRunEvents: (...a: unknown[]) => mockListRunEvents(...a),
  appendEvent: (...a: unknown[]) => mockAppendEvent(...a),
}))

import { runApprovalRequest, APPROVAL_CHECKPOINT_KEY } from "./approval"
import {
  approvalId,
  getPendingApproval,
  respondToApproval,
  __resetApprovalRegistryForTesting,
} from "@/lib/workflow/runtime/approval-registry"
import { _clearWakeBusForTest } from "@/lib/workflow/runtime/wake-bus"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflowWaitpoint, decideWorkflowWaitpoint } from "@/lib/db/workflow-waitpoints"

function makeCtx(
  params: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal
): StepExecutionContext {
  return {
    runId: "run_apr",
    workflowId: "wf_apr",
    stepId: "n_gate",
    params,
    upstream: {},
    trigger: { workflowId: "wf_apr", kind: "trigger.manual", payload: {}, originAt: 0 },
    signal,
    log: jest.fn(),
    resolveSecret: async () => undefined,
  } as unknown as StepExecutionContext
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const id = approvalId("run_apr", "n_gate")
const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await __resetApprovalRegistryForTesting()
  jest.clearAllMocks()
  mockListRunEvents.mockResolvedValue([])
})
afterEach(async () => {
  await __resetApprovalRegistryForTesting()
  _clearWakeBusForTest()
})
afterAll(dbFixture.dispose)

async function waitUntilPending() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const pending = await getPendingApproval(id)
    if (pending) return pending
    await flush()
  }
  throw new Error("approval did not become pending")
}

describe("runApprovalRequest", () => {
  it("requires a title", async () => {
    await expect(runApprovalRequest(makeCtx({}))).rejects.toThrow(/title is required/)
  })

  it("notifies, waits, and routes an approval to the approved handle", async () => {
    const promise = runApprovalRequest(makeCtx({ title: "Ship it?", message: "v2.0" }))
    const pending = await waitUntilPending()
    expect(mockNotifyRequested).toHaveBeenCalledTimes(1)
    expect(mockAppendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "step.long_running.checkpoint",
        payload: expect.objectContaining({ checkpointKey: APPROVAL_CHECKPOINT_KEY }),
      })
    )
    expect(pending.title).toBe("Ship it?")

    await expect(
      respondToApproval(id, { decision: "approved", respondedBy: "device:dev-1" })
    ).resolves.toEqual({ ok: true })
    const result = await promise
    expect(result.decision).toBe("approved")
    expect(result.output).toMatchObject({
      approvalId: id,
      decision: "approved",
      respondedBy: "device:dev-1",
    })
    // Registry cleaned up; resolution fanned out.
    await expect(getPendingApproval(id)).resolves.toBeUndefined()
    expect(mockNotifyResolved).toHaveBeenCalledWith(expect.anything(), "approved")
  })

  it("routes a rejection to the rejected handle", async () => {
    const promise = runApprovalRequest(makeCtx({ title: "Ship it?" }))
    await waitUntilPending()
    await respondToApproval(id, { decision: "rejected", respondedBy: "desktop" })
    const result = await promise
    expect(result.decision).toBe("rejected")
  })

  it("times out as rejected by default", async () => {
    const promise = runApprovalRequest(makeCtx({ title: "Ship it?", timeoutMs: 1_000 }))
    await flush()
    // timeoutMs below the zod minimum is normalized by validation; the
    // executor honors whatever arrives. Advance past it.
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    const result = await promise
    expect(result.decision).toBe("rejected")
    expect(result.output).toMatchObject({ respondedBy: "timeout" })
    await expect(getPendingApproval(id)).resolves.toBeUndefined()
    // B02: foreground devices are told the question is gone.
    expect(mockNotifyResolved).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: id }),
      "timed_out"
    )
  }, 10_000)

  it("times out as a failure when onTimeout is fail", async () => {
    const promise = runApprovalRequest(
      makeCtx({ title: "Ship it?", timeoutMs: 1_000, onTimeout: "fail" })
    )
    await expect(promise).rejects.toMatchObject({
      message: expect.stringMatching(/no response within/),
      retryable: false,
    })
  }, 10_000)

  it("rethrows on abort (run cancellation)", async () => {
    const ac = new AbortController()
    const promise = runApprovalRequest(makeCtx({ title: "Ship it?" }, ac.signal))
    await waitUntilPending()
    ac.abort()
    await expect(promise).rejects.toThrow(/cancelled/)
    await expect(getPendingApproval(id)).resolves.toBeUndefined()
    expect(mockNotifyResolved).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: id }),
      "cancelled"
    )
  })

  it("re-arms after resume without re-notifying and keeps the original budget", async () => {
    const requestedAt = Date.now() - 500
    mockListRunEvents.mockResolvedValue([
      {
        runId: "run_apr",
        stepId: "n_gate",
        type: "step.long_running.checkpoint",
        payload: {
          checkpointKey: APPROVAL_CHECKPOINT_KEY,
          state: { approvalId: id, requestedAt },
        },
      },
    ])
    const promise = runApprovalRequest(makeCtx({ title: "Ship it?" }))
    const pending = await waitUntilPending()
    expect(mockNotifyRequested).not.toHaveBeenCalled()
    expect(mockAppendEvent).not.toHaveBeenCalled()
    expect(pending.requestedAt).toBe(requestedAt)
    await respondToApproval(id, { decision: "approved", respondedBy: "desktop" })
    await expect(promise).resolves.toMatchObject({ decision: "approved" })
  })

  it("resumes straight into the timeout outcome when the budget already expired", async () => {
    mockListRunEvents.mockResolvedValue([
      {
        runId: "run_apr",
        stepId: "n_gate",
        type: "step.long_running.checkpoint",
        payload: {
          checkpointKey: APPROVAL_CHECKPOINT_KEY,
          state: { approvalId: id, requestedAt: Date.now() - 7_200_000 },
        },
      },
    ])
    const result = await runApprovalRequest(makeCtx({ title: "Ship it?" }))
    expect(result.decision).toBe("rejected")
    expect(result.output).toMatchObject({ respondedBy: "timeout" })
  })

  it("keeps an approval stored before the deadline when re-entered after it", async () => {
    // The approval was persisted 30 minutes into a 1 h wait, then the process
    // died; the run is re-entered an hour after the deadline. The durable
    // decision stands — it must not be rewritten into a timeout.
    const requestedAt = Date.now() - 7_200_000
    mockListRunEvents.mockResolvedValue([
      {
        runId: "run_apr",
        stepId: "n_gate",
        type: "step.long_running.checkpoint",
        payload: { checkpointKey: APPROVAL_CHECKPOINT_KEY, state: { approvalId: id, requestedAt } },
      },
    ])
    await createWorkflowWaitpoint({
      id,
      kind: "approval",
      status: "pending",
      runId: "run_apr",
      workflowId: "wf_apr",
      stepId: "n_gate",
      key: "approval:run_apr:n_gate",
      createdAt: requestedAt,
      notBefore: requestedAt,
      expiresAt: requestedAt + 3_600_000,
      updatedAt: requestedAt,
    })
    expect(
      (
        await decideWorkflowWaitpoint(id, {
          outcome: "approved",
          respondedBy: "alice",
          resolvedAt: requestedAt + 1_800_000,
        })
      ).ok
    ).toBe(true)

    const result = await runApprovalRequest(makeCtx({ title: "Ship it?" }))
    expect(result.decision).toBe("approved")
    expect(result.output).toMatchObject({ respondedBy: "alice" })
  })

  it("refuses an answer that arrives after the deadline", async () => {
    const requestedAt = Date.now() - 7_200_000
    await createWorkflowWaitpoint({
      id,
      kind: "approval",
      status: "pending",
      runId: "run_apr",
      workflowId: "wf_apr",
      stepId: "n_gate",
      key: "approval:run_apr:n_gate",
      createdAt: requestedAt,
      notBefore: requestedAt,
      expiresAt: requestedAt + 3_600_000,
      updatedAt: requestedAt,
    })
    // No waiter is alive to write the timeout; the late answer still loses.
    await expect(
      respondToApproval(id, { decision: "approved", respondedBy: "late" })
    ).resolves.toEqual({ ok: false, reason: "expired" })
  })

  it("asks again in every loop iteration instead of reusing the first answer", async () => {
    const iterationCtx = (index: number) =>
      ({
        ...makeCtx({ title: "Ship item?" }),
        stepKey: `loop#${index}#n_gate`,
        iteration: { loopId: "loop", iterationIndex: index },
      }) as StepExecutionContext
    const firstId = approvalId("run_apr", "loop#0#n_gate")
    const first = runApprovalRequest(iterationCtx(0))
    for (let attempt = 0; attempt < 20 && !(await getPendingApproval(firstId)); attempt++) {
      await flush()
    }
    await respondToApproval(firstId, { decision: "approved", respondedBy: "desktop" })
    await expect(first).resolves.toMatchObject({ decision: "approved" })

    const secondId = approvalId("run_apr", "loop#1#n_gate")
    const second = runApprovalRequest(iterationCtx(1))
    for (let attempt = 0; attempt < 20 && !(await getPendingApproval(secondId)); attempt++) {
      await flush()
    }
    // The second item is pending on its own request, not resolved by the first.
    expect(await getPendingApproval(secondId)).toBeDefined()
    expect(mockNotifyRequested).toHaveBeenCalledTimes(2)
    await respondToApproval(secondId, { decision: "rejected", respondedBy: "desktop" })
    await expect(second).resolves.toMatchObject({
      decision: "rejected",
      output: expect.objectContaining({ approvalId: secondId }),
    })
  })
})
