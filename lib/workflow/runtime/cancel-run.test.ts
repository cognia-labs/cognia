/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

const mockNotify = jest.fn(async (..._a: unknown[]) => undefined)
const mockTrackEvent = jest.fn().mockResolvedValue(true)
jest.mock("./companion-run-events", () => ({
  emitCompanionEvent: jest.fn(),
  notifyCompanionsOfRunState: (...a: unknown[]) => mockNotify(...a),
}))
const mockTellEnded = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("./workflow-completion-fanout", () => ({
  tellWorkflowRunEnded: (...a: unknown[]) => mockTellEnded(...a),
}))
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...a: unknown[]) => mockTrackEvent(...a),
}))

import { cancelWorkflowRun } from "./cancel-run"
import { registerRun, unregisterRun } from "./run-cancel-registry"
import { getExecutorId, __resetRunLeaseForTesting } from "./run-lease"
import { __resetDbForTesting, getDb, whenSeeded } from "@/lib/db/schema"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

jest.setTimeout(30_000)

const FORMAL_BINDING: NonNullable<WorkflowRunRow["executionBinding"]> = {
  invocationId: "inv_c",
  versionId: "ver_c",
  deploymentId: "dep_c",
  deploymentRevision: 1,
  entrypoint: "http",
  caller: "app:app_c:release:rel_1",
}

function runRow(overrides: Partial<WorkflowRunRow> = {}): WorkflowRunRow {
  return {
    id: "run_c",
    workflowId: "wf_c",
    status: "running",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 1,
    workflowSnapshot: {} as WorkflowRunRow["workflowSnapshot"],
    executionBinding: FORMAL_BINDING,
    ...overrides,
  }
}

beforeAll(async () => {
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
})

beforeEach(async () => {
  jest.clearAllMocks()
  __resetRunLeaseForTesting()
  await getDb().workflowRuns.clear()
  await getDb().workflowInvocations.clear()
  await getDb().workflowRunEvents.clear()
  await getDb().workflowWaitpoints.clear()
})

describe("cancelWorkflowRun", () => {
  it("stops a run this process drives and leaves its end to the driver", async () => {
    await getDb().workflowRuns.put(
      runRow({
        attempt: 1,
        lease: { ownerId: getExecutorId(), claimedAt: 1, expiresAt: Date.now() + 60_000 },
      })
    )
    const ac = new AbortController()
    registerRun("run_c", ac)
    try {
      const result = await cancelWorkflowRun("run_c", "test")
      expect(result).toEqual({ cancelled: true, live: true, mode: "aborted" })
      expect(ac.signal.aborted).toBe(true)
      // A step may still be writing. Until its driver says so the run is not
      // over, and neither its slot nor its lease is anyone else's.
      const row = await getDb().workflowRuns.get("run_c")
      expect(row).toMatchObject({ status: "running", cancelRequestedAt: expect.any(Number) })
      expect(row?.lease).toBeDefined()
      expect(await getDb().workflowRunEvents.where("runId").equals("run_c").count()).toBe(0)
      expect(mockTrackEvent).not.toHaveBeenCalled()
    } finally {
      unregisterRun("run_c")
    }
  })

  it("ends an undriven run, its waits and its invocation together", async () => {
    await getDb().workflowInvocations.put({
      id: "inv_c",
      accountId: "acc_1",
      versionId: "ver_c",
      deploymentId: "dep_c",
      deploymentRevision: 1,
      entrypoint: "http",
      caller: "app:app_c:release:rel_1",
      runId: "run_c",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().workflowWaitpoints.put({
      id: "wait_c",
      kind: "approval",
      status: "pending",
      runId: "run_c",
      workflowId: "wf_c",
      stepId: "ask",
      key: "wait_c",
      createdAt: 1,
      notBefore: 1,
      updatedAt: 1,
    })
    await getDb().workflowRuns.put(runRow({ status: "waiting", attempt: 1 }))
    expect((await cancelWorkflowRun("run_c", "test")).mode).toBe("soft-cancelled")
    expect(await getDb().workflowRuns.get("run_c")).toMatchObject({ status: "cancelled" })
    expect(await getDb().workflowInvocations.get("inv_c")).toMatchObject({
      status: "completed",
      outcome: "cancelled",
    })
    expect((await getDb().workflowWaitpoints.get("wait_c"))?.status).toBe("cancelled")
    const events = await getDb().workflowRunEvents.where("runId").equals("run_c").toArray()
    expect(events.map((event) => event.type)).toEqual(["run_cancelled"])

    // X01: told once, by who ended it.
    await cancelWorkflowRun("run_c", "again")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockTellEnded.mock.calls).toEqual([["run_c", "cancelled"]])
  })

  it("does not emit product cancelled telemetry for a draft run (WT-02, WT-08)", async () => {
    await getDb().workflowRuns.put(runRow({ executionBinding: undefined }))
    const result = await cancelWorkflowRun("run_c", "test")
    expect(result).toEqual({ cancelled: true, live: false, mode: "soft-cancelled" })
    expect(await getDb().workflowRuns.get("run_c")).toMatchObject({ status: "cancelled" })
    expect(mockTrackEvent).not.toHaveBeenCalled()
  })

  it("signals the owning executor via cancelRequestedAt without emitting premature or duplicate cancelled events (WT-01)", async () => {
    await getDb().workflowRuns.put(
      runRow({
        lease: { ownerId: "exec_other", claimedAt: Date.now(), expiresAt: Date.now() + 60_000 },
      })
    )
    const first = await cancelWorkflowRun("run_c", "test")
    const second = await cancelWorkflowRun("run_c", "test again")
    expect(first).toEqual({ cancelled: true, live: false, mode: "lease-signalled" })
    expect(second).toEqual({ cancelled: true, live: false, mode: "lease-signalled" })
    const row = await getDb().workflowRuns.get("run_c")
    expect(row?.cancelRequestedAt).toEqual(expect.any(Number))
    expect(row?.status).toBe("running")
    expect(mockNotify).not.toHaveBeenCalled()
    expect(mockTrackEvent).not.toHaveBeenCalled()
  })

  it("soft-cancels when nobody drives the run (stale lease), settles its invocation quota, and fans out (WTA-13)", async () => {
    await getDb().workflowInvocations.put({
      id: "inv_c",
      accountId: "acc_1",
      versionId: "ver_c",
      deploymentId: "dep_c",
      deploymentRevision: 1,
      entrypoint: "http",
      caller: "app:app_c:release:rel_1",
      runId: "run_c",
      status: "admitted",
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().workflowRuns.put(
      runRow({
        status: "pending",
        queuedAt: 10,
        lease: { ownerId: "exec_dead", claimedAt: 1, expiresAt: 2 },
      })
    )
    const result = await cancelWorkflowRun("run_c", "test")
    expect(result).toEqual({ cancelled: true, live: false, mode: "soft-cancelled" })
    const row = await getDb().workflowRuns.get("run_c")
    expect(row?.status).toBe("cancelled")
    expect(row?.completedAt).toEqual(expect.any(Number))
    expect((await getDb().workflowInvocations.get("inv_c"))?.status).toBe("completed")
    expect(mockNotify).toHaveBeenCalledWith({
      runId: "run_c",
      workflowId: "wf_c",
      status: "cancelled",
    })
    expect(mockTrackEvent).toHaveBeenCalledTimes(1)
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "workflow.run.cancelled",
      expect.objectContaining({ runId: "run_c", durationMs: expect.any(Number) }),
      { correlationSamplingKey: "workflow.run:run_c" }
    )
  })

  it("soft-cancels a run leased by this very process id but not live (crashed loop)", async () => {
    await getDb().workflowRuns.put(
      runRow({
        lease: { ownerId: getExecutorId(), claimedAt: 1, expiresAt: Date.now() + 60_000 },
      })
    )
    const result = await cancelWorkflowRun("run_c", "test")
    expect(result.mode).toBe("soft-cancelled")
  })

  it("is a noop for terminal or unknown runs", async () => {
    await getDb().workflowRuns.put(runRow({ status: "succeeded" }))
    expect(await cancelWorkflowRun("run_c", "test")).toEqual({
      cancelled: false,
      live: false,
      mode: "noop",
    })
    expect(await cancelWorkflowRun("run_ghost", "test")).toMatchObject({ mode: "noop" })
    expect(mockTrackEvent).not.toHaveBeenCalled()
  })
})
