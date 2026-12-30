import "fake-indexeddb/auto"

import {
  __enableDbRuntimeForTesting,
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  __resetDbForTesting,
  getDb,
  LEGACY_COGNIA_DB_NAME,
} from "./schema"
import {
  appendAgentTeamTrajectory,
  projectAgentTeamDispatchEvent,
  advanceAgentTeamRemoteEvent,
  aggregateAgentTeamRunUsage,
  claimAgentTeamDispatchLease,
  createAgentTeamChildRun,
  createAgentTeamRun,
  createAgentTeamSteeringReceipt,
  getAgentTeamChildRun,
  getAgentTeamRun,
  listAgentTeamRecoveryCandidates,
  listAgentTeamRuns,
  listAgentTeamTrajectory,
  listAgentTeamEvidence,
  markAgentTeamCheckpoint,
  purgeAgentTeamRun,
  purgeManagedChildSessions,
  purgeAgentTeam,
  putAgentTeamContent,
  putAgentTeamEvidenceContent,
  renewAgentTeamDispatchLease,
  settleAgentTeamDispatchLease,
  updateAgentTeamSteeringReceipt,
  withdrawQueuedAgentTeamSteering,
  updateAgentTeamChildRun,
  updateAgentTeamChildRunIfCurrent,
  updateAgentTeamRunIfCurrent,
  settleAgentTeamRunIfCurrent,
  dexieTeamRunStore,
  getAgentTeamContent,
} from "./agent-team-runtime"
import {
  TEAM_RUN_STORE_CONTRACT,
  contractChild,
  contractRun,
  type StoreContractAssert,
} from "@cognia/agent-orchestration/store-contract"

const mockAgentInvoke = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/ai/agent/external/agent-transport", () => ({
  agentInvoke: (...args: unknown[]) => mockAgentInvoke(...args),
}))

describe("durable AgentTeam runtime persistence", () => {
  let disableDbRuntime: (() => void) | undefined

  beforeEach(async () => {
    mockAgentInvoke.mockReset().mockResolvedValue(undefined)
    disableDbRuntime = __enableDbRuntimeForTesting()
    __resetDbForTesting()
    await indexedDB.deleteDatabase(LEGACY_COGNIA_DB_NAME)
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disableDbRuntime?.()
  })

  it("preserves a pending stop intent when a late executor tries to complete the run", async () => {
    await dexieTeamRunStore.createRun({
      ...contractRun(),
      executionConstraints: undefined,
      stop: { state: "requested", action: "terminate", epoch: 1, requestedAt: 1 },
    })
    await createAgentTeamChildRun(
      contractChild({
        status: "completed",
        dispatchEpoch: 1,
        settledEpoch: 1,
        stop: {
          state: "confirmed",
          epoch: 1,
          requestedAt: 1,
          proof: { kind: "ack", epoch: 1, at: 2 },
        },
      })
    )
    const current = (await getAgentTeamRun("run-1"))!
    expect(
      await settleAgentTeamRunIfCurrent("run-1", current, {
        status: "completed",
        updatedAt: 2,
      })
    ).toBe("terminated")
    expect(await getAgentTeamRun("run-1")).toMatchObject({
      status: "terminated",
      completedAt: 2,
      stop: { state: "confirmed", action: "terminate" },
    })
  })

  it("keeps completed turns without disposal unconfirmed across repeated settlement", async () => {
    await dexieTeamRunStore.createRun({
      ...contractRun(),
      executionConstraints: undefined,
      stop: { state: "requested", action: "terminate", epoch: 1, requestedAt: 1 },
    })
    await createAgentTeamChildRun(contractChild({ status: "completed", dispatchEpoch: 1 }))
    for (let read = 0; read < 2; read++) {
      const current = (await getAgentTeamRun("run-1"))!
      expect(
        await settleAgentTeamRunIfCurrent("run-1", current, { status: "completed", updatedAt: 2 })
      ).toBe("needs_input")
      expect(await getAgentTeamRun("run-1")).toMatchObject({
        status: "needs_input",
        recoveryReason: "stop_unconfirmed",
        stop: { state: "unconfirmed" },
      })
    }
  })

  it.each(["none", "checkpoint", "trajectory"] as const)(
    "checks %s activity before settling a newly registered child",
    async (activity) => {
      await dexieTeamRunStore.createRun({ ...contractRun(), executionConstraints: undefined })
      await createAgentTeamChildRun(contractChild({ dispatchEpoch: 0 }))
      if (activity === "checkpoint") {
        await markAgentTeamCheckpoint({
          runId: "run-1",
          childRunId: "child-1",
          trajectorySequence: 0,
          decisionVersion: 0,
          replay: "needs_input",
          sideEffects: [{ id: "effect-1", kind: "tool", state: "unknown", replay: "unsafe" }],
          createdAt: 2,
        })
      } else if (activity === "trajectory") {
        await appendAgentTeamTrajectory({
          runId: "run-1",
          childRunId: "child-1",
          kind: "model_turn_started",
          correlationId: "turn-1",
          createdAt: 2,
        })
      }
      const run = (await getAgentTeamRun("run-1"))!
      expect(
        await settleAgentTeamRunIfCurrent(run.id, run, { status: "failed", updatedAt: 3 })
      ).toBe(activity === "none" ? "failed" : "needs_input")
      const child = await getAgentTeamChildRun("child-1")
      if (activity === "none") {
        expect(child?.stop).toMatchObject({
          state: "confirmed",
          proof: { kind: "ack", epoch: 0 },
        })
      } else {
        expect(child?.stop?.proof).toBeUndefined()
        expect(await getAgentTeamRun(run.id)).toMatchObject({
          status: "needs_input",
          recoveryReason: "stop_unconfirmed",
        })
      }
    }
  )

  it.each(["completed", "failed", "cancelled", "terminated"] as const)(
    "gates lifecycle %s on actual child stop evidence",
    async (status) => {
      await dexieTeamRunStore.createRun({ ...contractRun(), executionConstraints: undefined })
      await createAgentTeamChildRun(contractChild())
      await claimAgentTeamDispatchLease({
        childRunId: "child-1",
        leaseId: "lease-1",
        hostRef: "host-a",
        now: 1,
        ttlMs: 10,
        fenceCapable: true,
        fenceGraceMs: 5,
      })
      const run = (await getAgentTeamRun("run-1"))!
      expect(
        await settleAgentTeamRunIfCurrent(run.id, run, { status, completedAt: 10, updatedAt: 10 })
      ).toBe("needs_input")
      expect((await getAgentTeamRun(run.id))?.completedAt).toBeUndefined()
      const parked = (await getAgentTeamRun(run.id))!
      expect(
        await settleAgentTeamRunIfCurrent(run.id, parked, {
          status,
          completedAt: 16,
          updatedAt: 16,
        })
      ).toBe(status)
      expect((await getAgentTeamChildRun("child-1"))?.stop?.proof?.kind).toBe("fence-expiry")
      expect((await getAgentTeamRun(run.id))?.stop?.proof).toBeUndefined()
    }
  )

  it("scopes evidence to a run, child, task and attempt in creation order", async () => {
    for (const row of [
      { id: "old", runId: "run", childRunId: "child", taskId: "task", attempt: 1, createdAt: 1 },
      { id: "newer", runId: "run", childRunId: "child", taskId: "task", attempt: 2, createdAt: 4 },
      {
        id: "earlier",
        runId: "run",
        childRunId: "child",
        taskId: "task",
        attempt: 2,
        createdAt: 3,
      },
      {
        id: "other-child",
        runId: "run",
        childRunId: "other",
        taskId: "task",
        attempt: 2,
        createdAt: 2,
      },
      {
        id: "other-task",
        runId: "run",
        childRunId: "child",
        taskId: "other-task",
        attempt: 2,
        createdAt: 5,
      },
      {
        id: "other-run",
        runId: "other-run",
        childRunId: "child",
        taskId: "task",
        attempt: 2,
        createdAt: 6,
      },
    ])
      await putAgentTeamEvidenceContent({ ...row, kind: "activity", title: row.id })
    expect(
      (await listAgentTeamEvidence("run", { childRunId: "child", taskId: "task", attempt: 2 })).map(
        (row) => row.id
      )
    ).toEqual(["earlier", "newer"])
    expect(
      (await listAgentTeamEvidence("run", { taskId: "task", attempt: 2 })).map((row) => row.id)
    ).toEqual(["other-child", "earlier", "newer"])
    expect((await listAgentTeamEvidence("run")).map((row) => row.id)).toEqual([
      "old",
      "other-child",
      "earlier",
      "newer",
      "other-task",
    ])
  })

  it("persists a recoverable child trajectory with monotonic checkpoints", async () => {
    await createAgentTeamRun({
      id: "run-1",
      teamId: "team-1",
      projectId: "project-1",
      objective: "Ship the durable runtime",
      decisionVersion: 0,
      environmentVersionId: "env-v1",
      priority: 3,
      status: "running",
      createdAt: 10,
      updatedAt: 10,
    })
    await createAgentTeamChildRun({
      id: "child-1",
      runId: "run-1",
      teamId: "team-1",
      teammateId: "mate-1",
      taskId: "task-1",
      repositoryId: "primary",
      attempt: 1,
      status: "running",
      createdAt: 11,
      updatedAt: 11,
      resourceUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        wallTimeMs: 0,
        toolTimeMs: 0,
        attempts: 1,
        failures: 0,
      },
    })

    const first = await appendAgentTeamTrajectory({
      runId: "run-1",
      childRunId: "child-1",
      kind: "model_turn_started",
      correlationId: "turn-1",
      createdAt: 12,
      payload: { prompt: "redacted prompt" },
    })
    const second = await appendAgentTeamTrajectory({
      runId: "run-1",
      childRunId: "child-1",
      kind: "tool_result",
      correlationId: "tool-1",
      createdAt: 13,
      payload: { ok: true },
    })
    const checkpoint = await markAgentTeamCheckpoint({
      runId: "run-1",
      childRunId: "child-1",
      trajectorySequence: second.sequence,
      decisionVersion: 0,
      replay: "safe",
      sideEffects: [],
      createdAt: 14,
    })

    expect([first.sequence, second.sequence]).toEqual([1, 2])
    expect((await listAgentTeamTrajectory("run-1")).map((event) => event.sequence)).toEqual([1, 2])
    expect((await getAgentTeamChildRun("child-1"))?.lastCheckpointId).toBe(checkpoint.id)
    expect((await listAgentTeamRecoveryCandidates()).map((run) => run.id)).toEqual(["run-1"])
  })

  it("tracks queued steering independently from live delivery", async () => {
    await createAgentTeamRun({
      id: "run-2",
      teamId: "team-1",
      objective: "Steer safely",
      decisionVersion: 0,
      priority: 1,
      status: "paused",
      createdAt: 20,
      updatedAt: 20,
    })
    const queued = await createAgentTeamSteeringReceipt({
      id: "steer-1",
      runId: "run-2",
      childRunId: "child-2",
      message: "Check the migration",
      status: "queued",
      createdAt: 21,
      updatedAt: 21,
    })
    expect(queued.status).toBe("queued")

    await updateAgentTeamSteeringReceipt("steer-1", "delivered", 22)
    expect((await getDb().agentTeamSteeringReceipts.get("steer-1"))?.status).toBe("delivered")
  })

  it("withdraws only the steering that still waits for a dispatch", async () => {
    await createAgentTeamRun({
      id: "run-w",
      teamId: "team-1",
      objective: "Settle held steering",
      decisionVersion: 0,
      priority: 1,
      status: "running",
      createdAt: 20,
      updatedAt: 20,
    })
    await createAgentTeamChildRun({
      id: "child-w",
      runId: "run-w",
      teamId: "team-1",
      teammateId: "mate-1",
      taskId: "task-1",
      repositoryId: "primary",
      status: "running",
      attempt: 1,
      resourceUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        wallTimeMs: 0,
        toolTimeMs: 0,
        attempts: 1,
        failures: 0,
      },
      createdAt: 20,
      updatedAt: 20,
    })
    for (const id of ["held", "taken"]) {
      await createAgentTeamSteeringReceipt({
        id,
        runId: "run-w",
        childRunId: "child-w",
        message: "Check the migration",
        status: "queued",
        createdAt: 21,
        updatedAt: 21,
      })
    }
    await updateAgentTeamSteeringReceipt("taken", "applied", 22)
    expect((await getAgentTeamChildRun("child-w"))?.pendingSteeringCount).toBe(1)

    await expect(
      withdrawQueuedAgentTeamSteering(["held", "taken", "missing"], 23, "turn_ended")
    ).resolves.toEqual(["rejected", "applied", "rejected"])

    expect(await getDb().agentTeamSteeringReceipts.get("held")).toMatchObject({
      status: "rejected",
      reason: "turn_ended",
      updatedAt: 23,
    })
    expect((await getDb().agentTeamSteeringReceipts.get("taken"))?.status).toBe("applied")
    // Withdrawn steering leaves the child's pending set, so no dispatch reads it.
    expect((await getAgentTeamChildRun("child-w"))?.pendingSteeringCount).toBe(0)
  })

  it("uses the child row for lease CAS, renewal, settlement, and event dedupe", async () => {
    await createAgentTeamRun({
      id: "run-lease",
      teamId: "team-1",
      objective: "Dispatch once",
      decisionVersion: 0,
      priority: 1,
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    })
    await createAgentTeamChildRun({
      id: "child-lease",
      runId: "run-lease",
      teamId: "team-1",
      teammateId: "mate-1",
      taskId: "task-1",
      repositoryId: "primary",
      attempt: 1,
      status: "queued",
      resourceUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        wallTimeMs: 0,
        toolTimeMs: 0,
        attempts: 1,
        failures: 0,
      },
      createdAt: 1,
      updatedAt: 1,
    })

    expect(
      await claimAgentTeamDispatchLease({
        childRunId: "child-lease",
        leaseId: "lease-a",
        hostRef: "device:a",
        now: 10,
      })
    ).toMatchObject({ dispatchLeaseId: "lease-a", dispatchLeaseExpiresAt: 60_010 })
    expect(
      await claimAgentTeamDispatchLease({
        childRunId: "child-lease",
        leaseId: "lease-b",
        hostRef: "device:b",
        now: 11,
      })
    ).toBeUndefined()
    expect(await renewAgentTeamDispatchLease("child-lease", "lease-b", 20, undefined, 1)).toBe(
      false
    )
    expect(await renewAgentTeamDispatchLease("child-lease", "lease-a", 20, undefined, 1)).toBe(true)
    expect(
      await advanceAgentTeamRemoteEvent("child-lease", undefined, "event-1", 21, undefined, 1)
    ).toBe(true)
    expect(
      await advanceAgentTeamRemoteEvent("child-lease", undefined, "event-1", 22, undefined, 1)
    ).toBe(false)
    await expect(
      advanceAgentTeamRemoteEvent(
        "child-lease",
        "event-1",
        "event-2",
        23,
        {
          runId: "wrong-run",
          event: { text: "no" },
        },
        1
      )
    ).rejects.toThrow("another run")
    expect((await getAgentTeamChildRun("child-lease"))?.lastRemoteEventId).toBe("event-1")
    const envelope = { type: "delta", text: "x".repeat(9000) }
    expect(
      await advanceAgentTeamRemoteEvent(
        "child-lease",
        "event-1",
        "event-2",
        24,
        {
          runId: "run-lease",
          event: envelope,
        },
        1
      )
    ).toBe(true)
    expect(
      await advanceAgentTeamRemoteEvent(
        "child-lease",
        "event-1",
        "event-2",
        25,
        {
          runId: "run-lease",
          event: envelope,
        },
        1
      )
    ).toBe(false)
    const events = await listAgentTeamTrajectory("run-lease")
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: "remote_event", correlationId: "event-2" })
    expect(await getDb().agentTeamContentObjects.get(events[0]!.contentHash!)).toMatchObject({
      byteLength: 9026,
    })
    expect(await settleAgentTeamDispatchLease("child-lease", "lease-b", 23, 1)).toBe(false)
    expect(await settleAgentTeamDispatchLease("child-lease", "lease-a", 23, 1)).toBe(true)
  })

  it("fences late lifecycle and result projections atomically with the execution journal", async () => {
    await createAgentTeamRun({ ...contractRun(), executionConstraints: undefined })
    await createAgentTeamChildRun(contractChild({ dispatchEpoch: 2 }))
    await getDb().executionRuns.add({
      id: "execution:team:run-1",
      kind: "team",
      sourceId: "run-1",
      title: "test",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    for (const type of ["step.started", "step.completed", "tool.completed"] as const) {
      const event = {
        type,
        ts: 10,
        visibility: "summary" as const,
        sourceEventId: type,
        payload: { stepId: "task-1", childRunId: "child-1" },
      }
      expect(await projectAgentTeamDispatchEvent("child-1", 1, 10, event)).toBe(false)
      expect(await getDb().executionRunEvents.count()).toBe(0)
      expect(await projectAgentTeamDispatchEvent("child-1", 2, 10, event)).toBe(true)
      await getDb().executionRunEvents.clear()
    }
    expect(
      (await listAgentTeamTrajectory("run-1")).filter(
        (event) => event.payload?.action === "epoch_rejected"
      )
    ).toHaveLength(3)
  })

  it("rolls content back when evidence reference insertion fails", async () => {
    const fail = () => {
      throw new Error("reference rejected")
    }
    const db = getDb()
    db.agentTeamEvidence.hook("creating", fail)
    try {
      await expect(
        putAgentTeamEvidenceContent(
          {
            id: "evidence",
            runId: "run",
            taskId: "task",
            kind: "outcome",
            title: "result",
            createdAt: 1,
          },
          "payload"
        )
      ).rejects.toThrow("reference rejected")
      expect(await db.agentTeamContentObjects.count()).toBe(0)
    } finally {
      db.agentTeamEvidence.hook("creating").unsubscribe(fail)
    }
  })

  it("atomically retains other runs' shared content while deleting only owned orphans", async () => {
    const row = { taskId: "task", kind: "outcome" as const, title: "result", createdAt: 1 }
    const shared = await putAgentTeamEvidenceContent(
      { ...row, id: "a", runId: "removed" },
      "shared"
    )
    await putAgentTeamEvidenceContent({ ...row, id: "b", runId: "live" }, "shared")
    const owned = await putAgentTeamEvidenceContent({ ...row, id: "c", runId: "removed" }, "owned")
    const inFlight = await putAgentTeamContent("not yet referenced", "text/plain", 1)
    await purgeAgentTeamRun("removed")
    expect(await getDb().agentTeamContentObjects.get(shared.contentHash!)).toBeDefined()
    expect(await getDb().agentTeamContentObjects.get(owned.contentHash!)).toBeUndefined()
    expect(await getDb().agentTeamContentObjects.get(inFlight.hash)).toBeDefined()
  })

  it("stores trajectory bytes and reference in one transaction", async () => {
    const event = await appendAgentTeamTrajectory(
      { runId: "run", correlationId: "turn-1", kind: "model_turn_completed", createdAt: 1 },
      { data: "result", mimeType: "text/plain" }
    )
    expect(event.contentHash).toMatch(/^sha256:/)
    expect(await getDb().agentTeamContentObjects.get(event.contentHash!)).toMatchObject({
      byteLength: 6,
    })
  })

  it("does not return content that disappeared or no longer matches its digest", async () => {
    const outcome = await putAgentTeamEvidenceContent(
      {
        id: "e-outcome",
        runId: "run",
        taskId: "task",
        kind: "outcome",
        title: "done",
        createdAt: 1,
      },
      "result"
    )
    const hash = outcome.contentHash!
    expect(await getAgentTeamContent(hash)).toMatchObject({ byteLength: 6 })
    await getDb().agentTeamContentObjects.update(hash, {
      data: new TextEncoder().encode("forged"),
    })
    expect(await getAgentTeamContent(hash)).toBeUndefined()
    await getDb().agentTeamContentObjects.delete(hash)
    expect(await getAgentTeamContent(hash)).toBeUndefined()
  })

  it("recovers only runs interrupted during active execution", async () => {
    for (const [index, status] of [
      "queued",
      "running",
      "pausing",
      "paused",
      "sleeping",
      "recovering",
      "needs_input",
    ].entries()) {
      await createAgentTeamRun({
        id: `run-${status}`,
        teamId: "team-recovery",
        objective: "Preserve deliberate runtime states",
        decisionVersion: 0,
        priority: 1,
        status: status as Parameters<typeof createAgentTeamRun>[0]["status"],
        createdAt: 30 + index,
        updatedAt: 30 + index,
      })
    }

    expect((await listAgentTeamRecoveryCandidates()).map((run) => run.id).sort()).toEqual([
      "run-pausing",
      "run-recovering",
      "run-running",
    ])
  })

  it("deduplicates content by digest and purges a complete run graph", async () => {
    await createAgentTeamRun({
      id: "run-3",
      teamId: "team-1",
      objective: "Collect evidence",
      decisionVersion: 0,
      priority: 1,
      status: "completed",
      createdAt: 30,
      updatedAt: 31,
    })
    const first = await putAgentTeamContent("same evidence", "text/plain", 32)
    const second = await putAgentTeamContent("same evidence", "text/plain", 33)
    expect(second.hash).toBe(first.hash)
    expect(await getDb().agentTeamContentObjects.count()).toBe(1)

    await purgeAgentTeamRun("run-3")
    expect(await getAgentTeamRun("run-3")).toBeUndefined()
  })

  it("aggregates real child usage without inventing a synthetic unit", async () => {
    await createAgentTeamRun({
      id: "run-usage",
      teamId: "team-1",
      objective: "Measure work",
      decisionVersion: 0,
      priority: 1,
      status: "running",
      createdAt: 40,
      updatedAt: 40,
    })
    for (const [index, totalTokens] of [30, 70].entries()) {
      await createAgentTeamChildRun({
        id: `child-usage-${index}`,
        runId: "run-usage",
        teamId: "team-1",
        teammateId: `mate-${index}`,
        taskId: `task-${index}`,
        repositoryId: "primary",
        attempt: 1,
        status: "running",
        createdAt: 41 + index,
        updatedAt: 41 + index,
        resourceUsage: {
          promptTokens: totalTokens - 10,
          completionTokens: 10,
          totalTokens,
          wallTimeMs: 100 + index * 50,
          toolTimeMs: 20,
          attempts: 1,
          failures: 0,
        },
      })
      await updateAgentTeamChildRun(`child-usage-${index}`, { status: "completed" })
    }

    const usage = await aggregateAgentTeamRunUsage("run-usage", 50)
    expect(usage).toMatchObject({ totalTokens: 100, wallTimeMs: 150, toolTimeMs: 40, attempts: 2 })
    expect(usage).not.toHaveProperty("acu")
    expect((await getAgentTeamRun("run-usage"))?.resourceUsage).toEqual(usage)
  })

  it("conditionally updates a child only while status and version are current", async () => {
    await createAgentTeamRun({
      id: "run-cas",
      teamId: "team-1",
      objective: "Protect terminal state",
      decisionVersion: 0,
      priority: 1,
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    })
    await createAgentTeamChildRun({
      id: "child-cas",
      runId: "run-cas",
      teamId: "team-1",
      teammateId: "mate-1",
      taskId: "task-1",
      repositoryId: "primary",
      attempt: 1,
      status: "running",
      createdAt: 1,
      updatedAt: 2,
      resourceUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        wallTimeMs: 0,
        toolTimeMs: 0,
        attempts: 1,
        failures: 0,
      },
    })

    await expect(
      updateAgentTeamChildRunIfCurrent(
        "child-cas",
        { status: "running", updatedAt: 2 },
        { status: "pausing", updatedAt: 3 }
      )
    ).resolves.toBe(true)
    await expect(
      updateAgentTeamChildRunIfCurrent(
        "child-cas",
        { status: "running", updatedAt: 2 },
        { status: "paused", updatedAt: 4 }
      )
    ).resolves.toBe(false)
    await expect(
      updateAgentTeamChildRunIfCurrent(
        "child-cas",
        { status: "pausing", updatedAt: 2 },
        { status: "paused", updatedAt: 4 }
      )
    ).resolves.toBe(false)
    expect(await getAgentTeamChildRun("child-cas")).toMatchObject({
      status: "pausing",
      updatedAt: 3,
    })
  })

  it("does not let a stale recovery update overwrite a run's terminal state", async () => {
    await createAgentTeamRun({
      id: "run-terminal",
      teamId: "team",
      objective: "Protect terminal state",
      decisionVersion: 0,
      priority: 1,
      status: "running",
      createdAt: 1,
      updatedAt: 2,
    })
    const expected = { status: "running" as const, updatedAt: 2 }
    const results = await Promise.all([
      updateAgentTeamRunIfCurrent("run-terminal", expected, { status: "terminated", updatedAt: 3 }),
      updateAgentTeamRunIfCurrent("run-terminal", expected, { status: "recovering", updatedAt: 4 }),
    ])
    expect(results).toEqual([true, false])
    await expect(
      updateAgentTeamRunIfCurrent(
        "run-terminal",
        { status: "terminated", updatedAt: 2 },
        { status: "running" }
      )
    ).resolves.toBe(false)
    await expect(
      updateAgentTeamRunIfCurrent("missing", expected, { status: "running" })
    ).resolves.toBe(false)
    expect(await getAgentTeamRun("run-terminal")).toMatchObject({
      status: "terminated",
      updatedAt: 3,
    })
  })

  it("cleans managed native history before deleting rows and retains all team runs on failure", async () => {
    for (const suffix of ["a", "b"]) {
      await createAgentTeamRun({
        id: `run-${suffix}`,
        teamId: "managed-team",
        objective: "Cleanup",
        decisionVersion: 0,
        priority: 1,
        status: "completed",
        createdAt: 1,
        updatedAt: 1,
      })
      await createAgentTeamChildRun({
        id: `child-${suffix}`,
        runId: `run-${suffix}`,
        teamId: "managed-team",
        teammateId: `mate-${suffix}`,
        taskId: `task-${suffix}`,
        repositoryId: "primary",
        attempt: 1,
        status: "completed",
        sessionId: `cognia-gateway:gateway-${suffix}:native`,
        createdAt: 1,
        updatedAt: 1,
        resourceUsage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallTimeMs: 0,
          toolTimeMs: 0,
          attempts: 1,
          failures: 0,
        },
      })
    }
    mockAgentInvoke
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("native task is active"))
    await expect(purgeAgentTeam("managed-team")).rejects.toThrow("native task is active")
    expect(await listAgentTeamRuns("managed-team")).toHaveLength(2)
    expect(await getAgentTeamChildRun("child-a")).toBeDefined()
    expect(await getAgentTeamChildRun("child-b")).toBeDefined()
    await purgeAgentTeam("managed-team")
    expect(mockAgentInvoke).toHaveBeenCalledWith("external_agent_delete_gateway_task", {
      taskId: "gateway-a",
    })
    expect(mockAgentInvoke).toHaveBeenCalledWith("external_agent_delete_gateway_task", {
      taskId: "gateway-b",
    })
    expect(await listAgentTeamRuns("managed-team")).toEqual([])
  })

  it.each(["run", "team"])(
    "retains changed gateway links during %s deletion for retry",
    async (scope) => {
      await createAgentTeamRun({
        id: "run-race",
        teamId: "managed-team",
        objective: "Cleanup",
        decisionVersion: 0,
        priority: 1,
        status: "completed",
        createdAt: 1,
        updatedAt: 1,
      })
      await createAgentTeamChildRun({
        id: "child-race",
        runId: "run-race",
        teamId: "managed-team",
        teammateId: "mate",
        taskId: "task",
        repositoryId: "primary",
        attempt: 1,
        status: "completed",
        sessionId: "cognia-gateway:old-task:native",
        createdAt: 1,
        updatedAt: 1,
        resourceUsage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallTimeMs: 0,
          toolTimeMs: 0,
          attempts: 1,
          failures: 0,
        },
      })
      const purge = () =>
        scope === "run" ? purgeAgentTeamRun("run-race") : purgeAgentTeam("managed-team")
      mockAgentInvoke.mockImplementationOnce(async () => {
        await getDb().agentTeamChildRuns.update("child-race", {
          sessionId: "cognia-gateway:new-task:native",
        })
      })
      await expect(purge()).rejects.toThrow("tasks changed")
      expect(await getAgentTeamRun("run-race")).toBeDefined()
      expect(await getAgentTeamChildRun("child-race")).toMatchObject({
        sessionId: "cognia-gateway:new-task:native",
      })
      await purge()
      expect(mockAgentInvoke).toHaveBeenCalledWith("external_agent_delete_gateway_task", {
        taskId: "new-task",
      })
      expect(await getAgentTeamRun("run-race")).toBeUndefined()
    }
  )

  it("stops deleting gateway tasks when the original account closes", async () => {
    const children = ["first", "second"].map((id) =>
      contractChild({ id, sessionId: `cognia-gateway:${id}:native` })
    )
    mockAgentInvoke.mockImplementationOnce(async () => activateAccountDatabase("changed-team"))
    try {
      await expect(purgeManagedChildSessions(children)).rejects.toThrow()
      expect(mockAgentInvoke).toHaveBeenCalledTimes(1)
      expect(mockAgentInvoke).toHaveBeenCalledWith("external_agent_delete_gateway_task", {
        taskId: "first",
      })
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("deduplicates managed task cleanup across resumed child attempts", async () => {
    await createAgentTeamRun({
      id: "run-dedup",
      teamId: "managed-team",
      objective: "Cleanup",
      decisionVersion: 0,
      priority: 1,
      status: "completed",
      createdAt: 1,
      updatedAt: 1,
    })
    for (const suffix of ["a", "b"])
      await createAgentTeamChildRun({
        id: `child-${suffix}`,
        runId: "run-dedup",
        teamId: "managed-team",
        teammateId: "mate",
        taskId: "task",
        repositoryId: "primary",
        attempt: 1,
        status: "completed",
        sessionId: "cognia-gateway:shared-task:native",
        createdAt: 1,
        updatedAt: 1,
        resourceUsage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallTimeMs: 0,
          toolTimeMs: 0,
          attempts: 1,
          failures: 0,
        },
      })
    await purgeAgentTeamRun("run-dedup")
    expect(mockAgentInvoke).toHaveBeenCalledTimes(1)
    expect(await getAgentTeamRun("run-dedup")).toBeUndefined()
  })

  it("purges every durable run for an explicitly deleted team", async () => {
    for (const id of ["run-team-a", "run-team-b"]) {
      await createAgentTeamRun({
        id,
        teamId: "team-delete",
        objective: "Delete explicitly",
        decisionVersion: 0,
        priority: 1,
        status: "completed",
        createdAt: 60,
        updatedAt: 60,
      })
    }
    await purgeAgentTeam("team-delete")
    expect(await listAgentTeamRuns("team-delete")).toEqual([])
  })
})

describe("the Dexie TeamRunStore satisfies the orchestration store contract (ADR-0217)", () => {
  let disableDbRuntime: (() => void) | undefined
  const assert: StoreContractAssert = {
    equal: (actual, expected) => expect(actual).toEqual(expected),
    ok: (value, message) =>
      expect({ value: Boolean(value), message }).toEqual({ value: true, message }),
    rejects: async (promise, message) => {
      await expect(promise).rejects.toThrow(message)
    },
  }

  beforeEach(async () => {
    disableDbRuntime = __enableDbRuntimeForTesting()
    __resetDbForTesting()
    await indexedDB.deleteDatabase(LEGACY_COGNIA_DB_NAME)
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disableDbRuntime?.()
  })

  for (const contractCase of TEAM_RUN_STORE_CONTRACT) {
    it(contractCase.name, () => contractCase.run(dexieTeamRunStore, assert))
  }
})
