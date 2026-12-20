/**
 * @jest-environment jsdom
 *
 * A run whose lease renewal finds another owner is fenced: it stops at once and
 * leaves the run row to the executor that took it over (ADR-0217 follow-up).
 */
import "fake-indexeddb/auto"

let capturedLeaseLost: (() => void) | undefined
jest.mock("./run-lease", () => {
  const actual = jest.requireActual("./run-lease")
  return {
    ...actual,
    startLeaseHeartbeat: (runId: string, opts: { onLeaseLost?: () => void }) => {
      capturedLeaseLost = opts.onLeaseLost
      return actual.startLeaseHeartbeat(runId, { ...opts, ttlMs: 600_000 })
    },
  }
})
const mockEmitCompletionFanout = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./workflow-completion-fanout", () => ({
  emitWorkflowCompletedFanout: (...args: unknown[]) => mockEmitCompletionFanout(...args),
}))
let mockStepBoundary: (() => Promise<void>) | undefined
jest.mock("./step-executor", () => {
  const actual = jest.requireActual<typeof import("./step-executor")>("./step-executor")
  return {
    ...actual,
    runStep: async (input: import("./step-executor").RunStepInput) => {
      if (input.node.id === "wait" && mockStepBoundary) await mockStepBoundary()
      return actual.runStep(input)
    },
  }
})

import { runWorkflow } from "./orchestrator"
import { claimRunLease } from "./run-lease"
import { approvalId } from "./approval-registry"
import { decideWorkflowWaitpoint, getWorkflowWaitpoint } from "@/lib/db/workflow-waitpoints"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  capturedLeaseLost = undefined
  mockStepBoundary = undefined
  mockEmitCompletionFanout.mockClear()
})
afterAll(dbFixture.dispose)

function waitingWorkflow(): VisualWorkflow {
  return {
    id: "wf_fence",
    schemaVersion: 2,
    name: "Fenced",
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: "t",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "start", params: {} },
      },
      {
        id: "wait",
        type: "flow.wait",
        typeVersion: 1,
        position: { x: 0, y: 100 },
        data: { label: "wait", params: { mode: "duration", durationMs: 20_000 } },
      },
    ],
    edges: [{ id: "e", source: "t", target: "wait" }],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  } as VisualWorkflow
}

describe("runWorkflow lease fencing", () => {
  it("stops a run that lost its lease and leaves the row to the new owner", async () => {
    const pending = runWorkflow({
      workflow: waitingWorkflow(),
      trigger: { workflowId: "wf_fence", kind: "trigger.manual", payload: {}, originAt: 1 },
      runId: "run_fence",
    })
    for (let i = 0; i < 100 && !capturedLeaseLost; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(capturedLeaseLost).toBeDefined()
    // Another executor took the run over and is driving it now.
    await getDb().workflowRuns.update("run_fence", {
      lease: { ownerId: "exec-other", claimedAt: Date.now(), expiresAt: Date.now() + 60_000 },
    })
    capturedLeaseLost!()

    await expect(pending).resolves.toEqual({ runId: "run_fence", status: "running" })
    const row = await getDb().workflowRuns.get("run_fence")
    expect(row?.status).toBe("running")
    expect(row?.lease?.ownerId).toBe("exec-other")
    expect(mockEmitCompletionFanout).not.toHaveBeenCalled()
  })

  it("refuses to commit terminal state or clear the new lease when lease transfers before next heartbeat (ADV-01)", async () => {
    const wf = waitingWorkflow()
    wf.nodes[1].data.params = { mode: "duration", durationMs: 1 }
    let unblock!: () => void
    const released = new Promise<void>((resolve) => {
      unblock = resolve
    })
    let notify!: () => void
    const reached = new Promise<void>((resolve) => {
      notify = resolve
    })
    mockStepBoundary = async () => {
      notify()
      await released
    }

    const pending = runWorkflow({
      workflow: wf,
      trigger: { workflowId: wf.id, kind: "trigger.manual", payload: {}, originAt: 1 },
      runId: "stale-owner",
    })
    try {
      await reached
      const first = await getDb().workflowRuns.get("stale-owner")
      expect(first?.lease).toBeDefined()
      expect(
        await claimRunLease("stale-owner", {
          ownerId: "second-executor",
          nowMs: first!.lease!.expiresAt + 1,
        })
      ).toBe("claimed")
      expect((await getDb().workflowRuns.get("stale-owner"))?.lease?.ownerId).toBe(
        "second-executor"
      )
    } finally {
      unblock()
    }

    await expect(pending).resolves.toEqual({ runId: "stale-owner", status: "running" })
    const row = await getDb().workflowRuns.get("stale-owner")
    expect(row?.status).toBe("running")
    expect(row?.lease?.ownerId).toBe("second-executor")
    expect(mockEmitCompletionFanout).not.toHaveBeenCalled()
  })

  it("keeps pending approvals intact when an old executor loses its lease (ADV-02)", async () => {
    const wf = waitingWorkflow()
    wf.nodes[1] = {
      id: "gate",
      type: "action.approval.request",
      typeVersion: 1,
      position: { x: 0, y: 100 },
      data: { label: "Handoff check", params: { title: "Synthetic approval" } },
    }
    wf.edges[0].target = "gate"
    const runId = "lease-approval"
    const approvalKey = approvalId(runId, "gate")
    const watchdog = new AbortController()
    const timeout = setTimeout(() => watchdog.abort(), 5_000)

    const pending = runWorkflow({
      workflow: wf,
      runId,
      trigger: { workflowId: wf.id, kind: "trigger.manual", payload: {}, originAt: 1 },
      signal: watchdog.signal,
    })
    try {
      for (
        let i = 0;
        i < 80 && (await getWorkflowWaitpoint(approvalKey))?.status !== "pending";
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect((await getWorkflowWaitpoint(approvalKey))?.status).toBe("pending")
      const first = await getDb().workflowRuns.get(runId)
      expect(
        await claimRunLease(runId, {
          ownerId: "second-executor",
          nowMs: first!.lease!.expiresAt + 1,
        })
      ).toBe("claimed")
      capturedLeaseLost!()

      await expect(pending).resolves.toEqual({ runId, status: "running" })
      const row = await getDb().workflowRuns.get(runId)
      expect(row).toMatchObject({ status: "running", lease: { ownerId: "second-executor" } })
      expect(row?.cancelRequestedAt).toBeUndefined()
      expect((await getWorkflowWaitpoint(approvalKey))?.status).toBe("pending")
      await expect(
        decideWorkflowWaitpoint(approvalKey, {
          outcome: "approved",
          respondedBy: "reviewer",
          resolvedAt: Date.now(),
        })
      ).resolves.toMatchObject({ ok: true, waitpoint: { status: "resolved" } })
    } finally {
      clearTimeout(timeout)
      watchdog.abort()
      await pending
    }
  })

  it("returns the replacement winner's output and does not duplicate terminal events when a takeover already succeeded (WTA-12)", async () => {
    const wf = waitingWorkflow()
    wf.nodes[1].data.params = { mode: "duration", durationMs: 1 }
    let unblock!: () => void
    const released = new Promise<void>((resolve) => {
      unblock = resolve
    })
    let notify!: () => void
    const reached = new Promise<void>((resolve) => {
      notify = resolve
    })
    mockStepBoundary = async () => {
      notify()
      await released
    }

    const runId = "stale-after-winner"
    const pending = runWorkflow({
      workflow: wf,
      trigger: { workflowId: wf.id, kind: "trigger.manual", payload: {}, originAt: 1 },
      runId,
      executionBinding: {
        invocationId: "inv_winner",
        versionId: "ver_1",
        deploymentId: "dep_1",
        deploymentRevision: 1,
        entrypoint: "http",
        caller: "test",
      },
    })
    try {
      await reached
      const first = await getDb().workflowRuns.get(runId)
      expect(first?.lease).toBeDefined()
      expect(
        await claimRunLease(runId, {
          ownerId: "replacement-executor",
          nowMs: first!.lease!.expiresAt + 1,
        })
      ).toBe("claimed")
      // Replacement executor commits authoritative winner output and logs completion.
      const winnerOutput = { authoritative: "winner-output" }
      const current = (await getDb().workflowRuns.get(runId))!
      const settled = {
        ...current,
        status: "succeeded" as const,
        completedAt: Date.now(),
        output: winnerOutput,
      }
      delete settled.lease
      await getDb().workflowRuns.put(settled)
      const { appendEvent } = await import("./event-log")
      await appendEvent({ runId, type: "run_completed", payload: winnerOutput })
    } finally {
      unblock()
    }

    const result = await pending
    expect(result).toEqual({
      runId,
      status: "succeeded",
      output: { authoritative: "winner-output" },
      error: undefined,
    })
    expect((await getDb().workflowRuns.get(runId))?.output).toEqual({
      authoritative: "winner-output",
    })
    const completedEvents = (
      await getDb().workflowRunEvents.where("runId").equals(runId).toArray()
    ).filter((event) => event.type === "run_completed")
    expect(completedEvents).toHaveLength(1)
    expect(mockEmitCompletionFanout).not.toHaveBeenCalled()
  })

  it("returns the takeover winner's terminal output even when heartbeat already flagged leaseLost (WTA-12)", async () => {
    const wf = waitingWorkflow()
    const runId = "heartbeat-lost-after-winner"
    const pending = runWorkflow({
      workflow: wf,
      trigger: { workflowId: wf.id, kind: "trigger.manual", payload: {}, originAt: 1 },
      runId,
    })
    for (let i = 0; i < 100 && !capturedLeaseLost; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(capturedLeaseLost).toBeDefined()
    const current = (await getDb().workflowRuns.get(runId))!
    const settled = {
      ...current,
      status: "succeeded" as const,
      completedAt: Date.now(),
      output: { winner: "from-takeover" },
    }
    delete settled.lease
    await getDb().workflowRuns.put(settled)
    capturedLeaseLost!()

    await expect(pending).resolves.toEqual({
      runId,
      status: "succeeded",
      output: { winner: "from-takeover" },
      error: undefined,
    })
  })
})
