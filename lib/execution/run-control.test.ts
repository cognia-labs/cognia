/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import {
  createExecutionRun,
  runEventJournal,
  getExecutionRun,
  listExecutionRunEvents,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import type { ExecutionRun, RunControlCommand } from "@cognia/plugin-contract/types/execution/run"
import {
  createRunInterrupt,
  executeRunControlCommand,
  executeRunControlCommandUnlocked,
  resolveRunInterruptFromSource,
  expireRunInterruptFromSource,
  recoverPendingRunInterrupts,
  registerRunControlHandler,
  RUNTIME_STOP_ACTOR,
  stopRunTree,
} from "./run-control"
import { __resetRunRetryHandlersForTesting, registerRunRetryHandler } from "./run-retry-registry"
import { registerRunStop } from "./run-stops"

describe("execution run controls", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  async function seed(): Promise<void> {
    await createExecutionRun({
      id: "run-1",
      kind: "agent-turn",
      sourceId: "turn-1",
      title: "Agent",
      status: "running",
      initiator: { remoteUserId: "owner" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
  }

  it("journals a declared safe bare tool identity for approval correlation", async () => {
    await seed()
    await createRunInterrupt({
      id: "tool-interrupt:run-1:request-1",
      runId: "run-1",
      type: "tool_approval",
      title: "Allow",
      toolName: "mcp__issues__issue_list",
      status: "pending",
      createdAt: 2,
      expiresAt: 1000,
    })
    const events = await getDb().executionRunEvents.where("runId").equals("run-1").toArray()
    expect(events[0].payload).toMatchObject({ toolName: "issue_list", safeToolName: true })
    expect((await getDb().executionRuns.get("run-1"))?.latestSnapshot?.activities).toEqual([
      expect.objectContaining({
        toolName: "issue_list",
        approval: { requestId: "request-1", status: "pending" },
      }),
    ])
  })

  it("does not publish a settled interrupt before its resolution event commits", async () => {
    await seed()
    await createRunInterrupt({
      id: "approval-atomic",
      runId: "run-1",
      type: "tool_approval",
      title: "Allow",
      status: "pending",
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    })
    const unregister = registerRunControlHandler("agent-turn", async () => undefined)
    const db = getDb()
    const before = await db.executionRuns.get("run-1")
    const beforeOutbox = await db.notificationProjectionWork.toArray()
    const failResolution = (_key: unknown, event: { type: string }) => {
      if (event.type === "interrupt.resolved") throw new Error("journal unavailable")
    }
    db.executionRunEvents.hook("creating", failResolution)
    try {
      await expect(
        executeRunControlCommand({
          runId: "run-1",
          action: "approve",
          interruptId: "approval-atomic",
          expectedRevision: 1,
          idempotencyKey: "atomic-approval",
          actor: { remoteUserId: "owner" },
        })
      ).rejects.toThrow("journal unavailable")
      expect(await getDb().executionRunInterrupts.get("approval-atomic")).toMatchObject({
        status: "pending",
      })
      expect(await db.executionRuns.get("run-1")).toEqual(before)
      expect(await db.executionRunEvents.where("runId").equals("run-1").count()).toBe(1)
      expect(await db.notificationProjectionWork.toArray()).toEqual(beforeOutbox)
    } finally {
      db.executionRunEvents.hook("creating").unsubscribe(failResolution)
      unregister()
    }
  })

  it.each(["approve", "deny"] as const)(
    "commits %s with its projection and notification outbox",
    async (action) => {
      await seed()
      await createRunInterrupt({
        id: "approval-success",
        runId: "run-1",
        type: "tool_approval",
        title: "Allow",
        status: "pending",
        createdAt: 1,
        expiresAt: Date.now() + 60_000,
      })
      const unregister = registerRunControlHandler("agent-turn", async () => undefined)
      const append = jest.spyOn(runEventJournal, "append")
      try {
        await expect(
          executeRunControlCommand({
            runId: "run-1",
            action,
            interruptId: "approval-success",
            expectedRevision: 1,
            idempotencyKey: `success-${action}`,
            actor: { remoteUserId: "owner" },
          })
        ).resolves.toMatchObject({ accepted: true, currentRevision: 3 })
        const db = getDb()
        expect(await db.executionRunInterrupts.get("approval-success")).toMatchObject({
          status: action === "approve" ? "approved" : "denied",
        })
        expect(
          (await db.executionRuns.get("run-1"))?.latestSnapshot?.pendingInterrupt
        ).toBeUndefined()
        expect(await db.executionRunEvents.where("runId").equals("run-1").sortBy("seq")).toEqual([
          expect.objectContaining({ type: "interrupt.requested", seq: 1 }),
          expect.objectContaining({ type: "interrupt.resolved", seq: 2 }),
          expect.objectContaining({ type: "control.accepted", seq: 3 }),
        ])
        expect(await db.notificationProjectionWork.toArray()).toEqual([
          expect.objectContaining({ runId: "run-1", desiredRunSeq: 3 }),
        ])
        // Only the independent acknowledgement uses the retrying journal. The
        // resolution must remain on the interrupt's bound transaction.
        expect(append).toHaveBeenCalledTimes(1)
        expect(append).toHaveBeenCalledWith(
          "run-1",
          expect.objectContaining({ type: "control.accepted" })
        )
      } finally {
        append.mockRestore()
        unregister()
      }
    }
  )

  it("allows only the initiator or configured operators", async () => {
    await seed()
    const handler = jest.fn(async () => undefined)
    const unregister = registerRunControlHandler("agent-turn", handler)

    const denied = await executeRunControlCommand(
      {
        runId: "run-1",
        action: "stop",
        idempotencyKey: "cmd-denied",
        expectedRevision: 1,
        actor: { remoteUserId: "stranger" },
      },
      { operatorIds: ["operator"] }
    )
    const accepted = await executeRunControlCommand(
      {
        runId: "run-1",
        action: "stop",
        idempotencyKey: "cmd-operator",
        expectedRevision: 1,
        actor: { remoteUserId: "operator" },
      },
      { operatorIds: ["operator"] }
    )

    expect(denied).toMatchObject({ accepted: false, reason: "forbidden" })
    expect(accepted.accepted).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)
    unregister()
  })

  it("deduplicates callbacks and rejects stale optimistic revisions", async () => {
    await seed()
    const handler = jest.fn(async () => undefined)
    const unregister = registerRunControlHandler("agent-turn", handler)
    const command = {
      runId: "run-1",
      action: "pause" as const,
      idempotencyKey: "same-callback",
      expectedRevision: 0,
      actor: { remoteUserId: "owner" },
    }

    const first = await executeRunControlCommand(command)
    const duplicate = await executeRunControlCommand(command)
    const stale = await executeRunControlCommand({
      ...command,
      idempotencyKey: "stale",
      expectedRevision: 0,
    })

    expect(first.accepted).toBe(true)
    expect(duplicate).toMatchObject({ accepted: true, duplicate: true })
    expect(stale).toMatchObject({ accepted: false, reason: "revision_conflict" })
    expect(handler).toHaveBeenCalledTimes(1)
    unregister()
  })

  describe("recognising a command it already took (O14)", () => {
    const command = (over: Partial<RunControlCommand> = {}): RunControlCommand => ({
      runId: "run-1",
      action: "pause",
      idempotencyKey: "callback-1",
      expectedRevision: 0,
      actor: { remoteUserId: "owner" },
      ...over,
    })
    const addProgress = (count: number, afterSeq: number) =>
      getDb().executionRunEvents.bulkAdd(
        Array.from({ length: count }, (_, i) => ({
          id: `progress-${afterSeq + i + 1}`,
          runId: "run-1",
          seq: afterSeq + i + 1,
          ts: 1,
          type: "step.progress" as const,
          visibility: "summary" as const,
          payload: {},
        }))
      )
    async function eventsRead(run: () => Promise<unknown>): Promise<number> {
      const db = getDb()
      let read = 0
      const count = (row: unknown) => {
        if (row) read += 1
        return row
      }
      db.executionRunEvents.hook("reading", count as never)
      try {
        await run()
      } finally {
        db.executionRunEvents.hook("reading").unsubscribe(count as never)
      }
      return read
    }

    it("reads one event whether the run holds a hundred or five thousand", async () => {
      await seed()
      const handler = jest.fn(async () => ({
        steerReceiptIds: ["receipt-1"],
        steerDelivery: {
          status: "delivered" as const,
          deliveredCount: 1,
          queuedCount: 0,
          totalTargets: 1,
        },
      }))
      const unregister = registerRunControlHandler("agent-turn", handler)
      try {
        const first = await executeRunControlCommand(command())
        await addProgress(100, 1)
        const replay = () => executeRunControlCommand(command())
        const afterHundred = await eventsRead(replay)
        await addProgress(4_900, 101)
        const afterFiveThousand = await eventsRead(replay)

        expect(afterHundred).toBe(1)
        expect(afterFiveThousand).toBe(afterHundred)
        // The same receipt as the first answer, and the source is not asked again.
        expect(await replay()).toEqual({ ...first, duplicate: true })
        expect(handler).toHaveBeenCalledTimes(1)
      } finally {
        unregister()
      }
    })

    it("answers a refused command with the refusal it got", async () => {
      await seed()
      const handler = jest.fn(async () => undefined)
      const unregister = registerRunControlHandler("agent-turn", handler)
      try {
        const stale = command({ expectedRevision: 9 })
        await expect(executeRunControlCommand(stale)).resolves.toMatchObject({
          accepted: false,
          reason: "revision_conflict",
        })
        // Sent again it is still that command, though its revision would fit now.
        await expect(
          executeRunControlCommand({ ...stale, expectedRevision: 1 })
        ).resolves.toMatchObject({
          accepted: false,
          reason: "revision_conflict",
          duplicate: true,
        })
        expect(handler).not.toHaveBeenCalled()
      } finally {
        unregister()
      }
    })

    it("lets a command sent twice at once reach the source once", async () => {
      await seed()
      const handler = jest.fn(async () => undefined)
      const unregister = registerRunControlHandler("agent-turn", handler)
      try {
        const answers = await Promise.all([
          executeRunControlCommand(command()),
          executeRunControlCommand(command()),
        ])
        expect(answers.map((answer) => [answer.accepted, answer.duplicate ?? false])).toEqual([
          [true, false],
          [true, true],
        ])
        expect(handler).toHaveBeenCalledTimes(1)
      } finally {
        unregister()
      }
    })

    it("does not take another run's command for its own", async () => {
      await seed()
      const run = (await getDb().executionRuns.get("run-1"))!
      await createExecutionRun({ ...run, id: "run-2", sourceId: "turn-2" })
      const handler = jest.fn(async () => undefined)
      const unregister = registerRunControlHandler("agent-turn", handler)
      try {
        await executeRunControlCommand(command())
        const other = await executeRunControlCommand(command({ runId: "run-2" }))
        expect(other).toMatchObject({ accepted: true })
        expect(other).not.toHaveProperty("duplicate")
        expect(handler).toHaveBeenCalledTimes(2)
      } finally {
        unregister()
      }
    })
  })

  it("serializes concurrent controls so only one matching revision reaches the source", async () => {
    await seed()
    const handler = jest.fn(async () => Promise.resolve())
    const unregister = registerRunControlHandler("agent-turn", handler)
    const command = (idempotencyKey: string) => ({
      runId: "run-1",
      action: "stop" as const,
      idempotencyKey,
      expectedRevision: 0,
      actor: { remoteUserId: "owner" },
    })

    const results = await Promise.all([
      executeRunControlCommand(command("concurrent-1")),
      executeRunControlCommand(command("concurrent-2")),
    ])

    expect(results.filter((result) => result.accepted)).toHaveLength(1)
    expect(results).toContainEqual(expect.objectContaining({ reason: "revision_conflict" }))
    expect(handler).toHaveBeenCalledTimes(1)
    unregister()
  })

  it("rejects controls for terminal runs without mutating the immutable journal", async () => {
    await createExecutionRun({
      id: "terminal-run",
      kind: "agent-turn",
      sourceId: "turn-terminal",
      title: "Done",
      status: "completed",
      initiator: { remoteUserId: "owner" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 2,
      endedAt: 2,
    })
    const handler = jest.fn(async () => undefined)
    const unregister = registerRunControlHandler("agent-turn", handler)

    const result = await executeRunControlCommand({
      runId: "terminal-run",
      action: "stop",
      idempotencyKey: "terminal-control",
      expectedRevision: 0,
      actor: { remoteUserId: "owner" },
    })

    expect(result).toEqual({
      accepted: false,
      reason: "source_rejected",
      currentRevision: 0,
    })
    expect(handler).not.toHaveBeenCalled()
    expect(await getDb().executionRunEvents.where("runId").equals("terminal-run").count()).toBe(0)
    unregister()
  })

  it("expires approvals without executing a source handler", async () => {
    await seed()
    await createRunInterrupt({
      id: "interrupt-1",
      runId: "run-1",
      type: "tool_approval",
      status: "pending",
      title: "Run shell command",
      expiresAt: 10,
      createdAt: 1,
    })
    const handler = jest.fn(async () => undefined)
    const unregister = registerRunControlHandler("agent-turn", handler)

    const result = await executeRunControlCommand(
      {
        runId: "run-1",
        action: "approve",
        idempotencyKey: "approval",
        expectedRevision: 1,
        actor: { remoteUserId: "owner" },
        interruptId: "interrupt-1",
      },
      { now: 11 }
    )

    expect(result).toMatchObject({ accepted: false, reason: "interrupt_expired" })
    expect(handler).not.toHaveBeenCalled()
    expect(await getDb().executionRunInterrupts.get("interrupt-1")).toMatchObject({
      status: "expired",
    })
    unregister()
  })

  it("marks a non-expired agent approval as recovery-required after restart", async () => {
    await seed()
    await createRunInterrupt({
      id: "interrupt-restart",
      runId: "run-1",
      type: "tool_approval",
      status: "pending",
      title: "Run shell command",
      expiresAt: 100,
      createdAt: 1,
    })

    await recoverPendingRunInterrupts(50)

    expect(await getDb().executionRuns.get("run-1")).toMatchObject({
      status: "recovery_required",
    })
  })
})

describe("tree stop (ADR-0252 §3)", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  function row(id: string, patch: Partial<ExecutionRun> = {}): ExecutionRun {
    return {
      id,
      kind: "job",
      sourceId: id,
      title: id,
      status: "running",
      initiator: { remoteUserId: "owner" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      ...patch,
    }
  }

  /** root(team) → a(job) → a1(job); root → b(job, settled); root → c(workflow). */
  async function seedTree(rootPatch: Partial<ExecutionRun> = {}): Promise<void> {
    await createExecutionRun(row("root", { kind: "team", ...rootPatch }))
    await createExecutionRun(row("a", { parentRunId: "root", startedAt: 2 }))
    await createExecutionRun(row("a1", { parentRunId: "a", startedAt: 3 }))
    await createExecutionRun(row("b", { parentRunId: "root", status: "completed", startedAt: 4 }))
    await createExecutionRun(row("c", { kind: "workflow", parentRunId: "root", startedAt: 5 }))
  }

  function record() {
    const stopped: string[] = []
    const handler = (fail?: string) =>
      jest.fn(async (command: RunControlCommand) => {
        stopped.push(command.runId)
        if (command.runId === fail) throw new Error("wedged")
      })
    return { stopped, handler }
  }

  it("stops the root through its kind, then every live run under it, parents first", async () => {
    await seedTree()
    const { stopped, handler } = record()
    const team = handler()
    const job = handler()
    const workflow = handler()
    const off = [
      registerRunControlHandler("team", team),
      registerRunControlHandler("job", job),
      registerRunControlHandler("workflow", workflow),
    ]

    const result = await stopRunTree("root")

    expect(result).toEqual({ stopped: true, descendantsStopped: 3 })
    // The settled child is skipped; a child's child is reached after its parent.
    expect(stopped).toEqual(["root", "a", "a1", "c"])
    expect(team.mock.calls[0][0]).toMatchObject({
      action: "stop",
      runId: "root",
      expectedRevision: 0,
      actor: RUNTIME_STOP_ACTOR,
    })
    off.forEach((unregister) => unregister())
  })

  it("keeps stopping the rest when one child refuses", async () => {
    await seedTree()
    const { stopped, handler } = record()
    const off = [
      registerRunControlHandler("team", handler()),
      registerRunControlHandler("job", handler("a")),
      registerRunControlHandler("workflow", handler()),
    ]
    const result = await stopRunTree("root")
    expect(result.descendantsStopped).toBe(2)
    expect(stopped).toEqual(["root", "a", "a1", "c"])
    off.forEach((unregister) => unregister())
  })

  it("still stops the live runs under a settled root", async () => {
    await seedTree({ status: "cancelled" })
    const { stopped, handler } = record()
    const off = [
      registerRunControlHandler("team", handler()),
      registerRunControlHandler("job", handler()),
      registerRunControlHandler("workflow", handler()),
    ]
    const result = await stopRunTree("root")
    expect(result).toEqual({ stopped: false, reason: "terminal", descendantsStopped: 3 })
    expect(stopped).toEqual(["a", "a1", "c"])
    off.forEach((unregister) => unregister())
  })

  describe("delegations, which end on the stop they were asked (H04)", () => {
    const settle = async (command: RunControlCommand) => {
      await runEventJournal.append(command.runId, semanticRunEvent("run.cancelled", {}))
    }
    const statusOf = async (id: string) => (await getExecutionRun(id))?.status

    it("ends an empty one and a nested one, with the stop on record", async () => {
      await createExecutionRun(row("empty", { kind: "delegation" }))
      await createExecutionRun(row("outer", { kind: "delegation" }))
      await createExecutionRun(row("inner", { kind: "delegation", parentRunId: "outer" }))
      await createExecutionRun(row("work", { parentRunId: "inner" }))
      const off = [
        registerRunControlHandler("delegation", async () => undefined),
        registerRunControlHandler("job", settle),
      ]
      try {
        await expect(stopRunTree("empty")).resolves.toEqual({
          stopped: true,
          descendantsStopped: 0,
        })
        expect(await statusOf("empty")).toBe("cancelled")

        await expect(
          stopRunTree("outer", { idempotencyKey: "plugin-stop", actor: { remoteUserId: "p" } })
        ).resolves.toEqual({ stopped: true, descendantsStopped: 2 })
        expect([await statusOf("outer"), await statusOf("inner"), await statusOf("work")]).toEqual([
          "cancelled",
          "cancelled",
          "cancelled",
        ])
        expect(
          (await listExecutionRunEvents("outer")).find((event) => event.type === "control.accepted")
        ).toMatchObject({
          payload: { action: "stop", actorId: "p" },
          sourceEventId: "control:plugin-stop",
        })
      } finally {
        off.forEach((unregister) => unregister())
      }
    })

    it("does not call one stopped while a run under it refuses, and ends it once that has", async () => {
      await createExecutionRun(row("held", { kind: "delegation" }))
      await createExecutionRun(row("wedged", { parentRunId: "held" }))
      const off = [
        registerRunControlHandler("delegation", async () => undefined),
        registerRunControlHandler("job", async () => {
          throw new Error("wedged")
        }),
      ]
      try {
        await expect(stopRunTree("held")).resolves.toEqual({
          stopped: false,
          reason: "source_rejected",
          descendantsStopped: 0,
        })
        expect(await statusOf("held")).toBe("running")
        await runEventJournal.append("wedged", semanticRunEvent("run.failed", {}))
        const { maybeSettleDelegation } = await import("./delegation-bridge")
        await expect(maybeSettleDelegation("held")).resolves.toBe(true)
        expect(await statusOf("held")).toBe("cancelled")
      } finally {
        off.forEach((unregister) => unregister())
      }
    })
  })

  it("reports a root its kind refused, or that nothing handles", async () => {
    await createExecutionRun(row("lonely", { kind: "goal" }))
    await expect(stopRunTree("lonely")).resolves.toEqual({
      stopped: false,
      reason: "unsupported",
      descendantsStopped: 0,
    })
    const off = registerRunControlHandler("goal", async () => {
      throw new Error("engine said no")
    })
    await expect(stopRunTree("lonely")).resolves.toMatchObject({
      stopped: false,
      reason: "source_rejected",
    })
    off()
    await expect(stopRunTree("missing")).resolves.toEqual({
      stopped: false,
      reason: "run_not_found",
      descendantsStopped: 0,
    })
    // A child running here still stops when its row cannot be read.
    const stop = jest.fn()
    const unregister = registerRunStop("unreadable", stop)
    await expect(stopRunTree("unreadable")).resolves.toEqual({
      stopped: true,
      descendantsStopped: 0,
    })
    expect(stop).toHaveBeenCalledWith("execution_run_stopped")
    unregister()
  })

  it("stops a child through its registered stop without any handler installed", async () => {
    await createExecutionRun(row("solo"))
    await createExecutionRun(row("solo-child", { parentRunId: "solo" }))
    const rootStop = jest.fn()
    const childStop = jest.fn()
    const off = [registerRunStop("solo", rootStop), registerRunStop("solo-child", childStop)]
    await expect(stopRunTree("solo")).resolves.toEqual({ stopped: true, descendantsStopped: 1 })
    expect(rootStop).toHaveBeenCalled()
    expect(childStop).toHaveBeenCalled()
    off.forEach((unregister) => unregister())
  })

  it("cascades an operator's stop through the control gate to the live tree", async () => {
    await seedTree()
    const { stopped, handler } = record()
    const off = [
      registerRunControlHandler("team", handler()),
      registerRunControlHandler("job", handler()),
      registerRunControlHandler("workflow", handler()),
    ]
    const result = await executeRunControlCommand({
      runId: "root",
      action: "stop",
      idempotencyKey: "cockpit:root:stop:0",
      expectedRevision: 0,
      actor: { remoteUserId: "owner" },
    })
    expect(result.accepted).toBe(true)
    expect(stopped).toEqual(["root", "a", "a1", "c"])
    off.forEach((unregister) => unregister())
  })

  it("does not cascade a control other than stop", async () => {
    await seedTree()
    const { stopped, handler } = record()
    const off = [
      registerRunControlHandler("team", handler()),
      registerRunControlHandler("job", handler()),
    ]
    await executeRunControlCommand({
      runId: "root",
      action: "pause",
      idempotencyKey: "cockpit:root:pause:0",
      expectedRevision: 0,
      actor: { remoteUserId: "owner" },
    })
    expect(stopped).toEqual(["root"])
    off.forEach((unregister) => unregister())
  })
})

describe("stop against a handler that settles the journal itself", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("answers accepted when the stop handler journals the terminal event before the gate", async () => {
    await createExecutionRun({
      id: "run-team-1",
      kind: "team",
      sourceId: "run_team_1",
      title: "Squad",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const { runEventJournal, semanticRunEvent } = await import("@/lib/db/execution-runs")
    const handler = jest.fn(async () => {
      // What controlSquadRun does when no lifecycle is alive to abort.
      await runEventJournal.append(
        "run-team-1",
        semanticRunEvent(
          "run.cancelled",
          { reason: "operator_stop" },
          { ts: 5, sourceEventId: "agent-team:run_team_1:run.cancelled:5" }
        )
      )
    })
    const unregister = registerRunControlHandler("team", handler)
    try {
      const result = await executeRunControlCommand(
        {
          runId: "run-team-1",
          action: "stop",
          idempotencyKey: "cmd-stop",
          expectedRevision: 0,
          actor: { remoteUserId: "operator" },
        },
        { operatorIds: ["operator"] }
      )
      expect(result.accepted).toBe(true)
      const run = await getDb().executionRuns.get("run-team-1")
      expect(run?.status).toBe("cancelled")
      expect(result.currentRevision).toBe(run?.currentRevision)
    } finally {
      unregister()
    }
  })

  it("still throws for a non-stop action whose handler settled the run", async () => {
    await createExecutionRun({
      id: "run-team-2",
      kind: "team",
      sourceId: "run_team_2",
      title: "Squad",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const { runEventJournal, semanticRunEvent } = await import("@/lib/db/execution-runs")
    const unregister = registerRunControlHandler("team", async () => {
      await runEventJournal.append(
        "run-team-2",
        semanticRunEvent(
          "run.completed",
          { reason: "done" },
          { ts: 5, sourceEventId: "agent-team:run_team_2:run.completed:5" }
        )
      )
    })
    try {
      await expect(
        executeRunControlCommand(
          {
            runId: "run-team-2",
            action: "pause",
            idempotencyKey: "cmd-pause",
            expectedRevision: 0,
            actor: { remoteUserId: "operator" },
          },
          { operatorIds: ["operator"] }
        )
      ).rejects.toThrow(/terminal/)
    } finally {
      unregister()
    }
  })
})

describe("execution run retry", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetRunRetryHandlersForTesting()
  })

  async function seedSettled(
    status: "failed" | "cancelled" | "completed" = "failed"
  ): Promise<void> {
    await createExecutionRun({
      id: "run-settled",
      kind: "workflow",
      sourceId: "wf-run-1",
      title: "Nightly export",
      status,
      initiator: { remoteUserId: "owner" },
      currentRevision: 3,
      startedAt: 1,
      updatedAt: 9,
      endedAt: 9,
    })
  }

  function retryCommand(over: Record<string, unknown> = {}) {
    return {
      runId: "run-settled",
      action: "retry" as const,
      idempotencyKey: "press-1",
      expectedRevision: 3,
      actor: { remoteUserId: "owner" },
      ...over,
    }
  }

  /** A handler that behaves like a real engine: it mints its own run row. */
  function mintingHandler(replacementId = "run-replacement") {
    return jest.fn(async () => {
      await createExecutionRun({
        id: replacementId,
        kind: "workflow",
        sourceId: "wf-run-2",
        title: "Nightly export",
        status: "running",
        currentRevision: 0,
        startedAt: 20,
        updatedAt: 20,
      })
      return { runId: replacementId }
    })
  }

  it("mints a replacement, links it, and leaves the settled journal final", async () => {
    await seedSettled()
    const handler = mintingHandler()
    registerRunRetryHandler("workflow", handler)

    const result = await executeRunControlCommand(retryCommand())

    expect(result).toMatchObject({ accepted: true, retryRunId: "run-replacement" })
    expect(handler).toHaveBeenCalledTimes(1)
    // The whole reason retry could not land before: nothing may be appended to
    // a settled run, so the provenance is a row stamp instead.
    expect(await getDb().executionRunEvents.where("runId").equals("run-settled").count()).toBe(0)
    const settled = await getDb().executionRuns.get("run-settled")
    expect(settled).toMatchObject({
      status: "failed",
      currentRevision: 3,
      retry: { idempotencyKey: "press-1", runId: "run-replacement" },
    })
    expect((await getDb().executionRuns.get("run-replacement"))?.parentRunId).toBe("run-settled")
  })

  it("stops offering retry on the run it already replaced", async () => {
    await seedSettled()
    registerRunRetryHandler("workflow", mintingHandler())
    await executeRunControlCommand(retryCommand())

    const settled = await getDb().executionRuns.get("run-settled")
    expect(settled?.latestSnapshot?.allowedActions).toEqual(["open_details"])
  })

  it("answers a redelivered press with the replacement it already made", async () => {
    await seedSettled()
    const handler = mintingHandler()
    registerRunRetryHandler("workflow", handler)

    await executeRunControlCommand(retryCommand())
    const again = await executeRunControlCommand(retryCommand())

    expect(again).toMatchObject({
      accepted: true,
      duplicate: true,
      retryRunId: "run-replacement",
    })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("refuses a SECOND fork off one settled run and names the replacement", async () => {
    // Two live descendants of one commitment, and no way to say which one is
    // it. The answer is "retry the replacement", which is why the id comes back.
    await seedSettled()
    registerRunRetryHandler("workflow", mintingHandler())
    await executeRunControlCommand(retryCommand())

    const second = await executeRunControlCommand(retryCommand({ idempotencyKey: "press-2" }))

    expect(second).toMatchObject({
      accepted: false,
      reason: "already_retried",
      retryRunId: "run-replacement",
    })
  })

  it("refuses a kind with no re-dispatch instead of a generic engine refusal", async () => {
    await seedSettled()
    const result = await executeRunControlCommand(retryCommand())
    expect(result).toMatchObject({ accepted: false, reason: "unsupported_for_kind" })
  })

  it("keeps every OTHER action refused on a settled run", async () => {
    await seedSettled()
    registerRunRetryHandler("workflow", mintingHandler())
    const stopped = await executeRunControlCommand(retryCommand({ action: "stop" }))
    expect(stopped).toMatchObject({ accepted: false, reason: "source_rejected" })
  })

  it("does not retry a run that succeeded", async () => {
    // The button is never offered for `completed`, and the gate agrees: redoing
    // work that worked is a new request, not a retry of this one.
    await seedSettled("completed")
    const handler = mintingHandler()
    registerRunRetryHandler("workflow", async (context) => {
      if (context.run.status === "completed") {
        const error = new Error("cannot retry a completed run")
        error.name = "UnsupportedForKindError"
        throw error
      }
      return handler()
    })
    const result = await executeRunControlCommand(retryCommand())
    expect(result).toMatchObject({ accepted: false, reason: "unsupported_for_kind" })
  })

  it("authorizes and revision-checks without touching the settled journal", async () => {
    await seedSettled()
    const handler = mintingHandler()
    registerRunRetryHandler("workflow", handler)

    const stranger = await executeRunControlCommand(
      retryCommand({ actor: { remoteUserId: "stranger" } })
    )
    const stale = await executeRunControlCommand(retryCommand({ expectedRevision: 1 }))

    expect(stranger).toMatchObject({ accepted: false, reason: "forbidden" })
    expect(stale).toMatchObject({ accepted: false, reason: "revision_conflict" })
    expect(handler).not.toHaveBeenCalled()
    // `reject()` would have appended `control.rejected`, which a terminal
    // journal refuses — so a refusal here has to be an answer, not a throw.
    expect(await getDb().executionRunEvents.where("runId").equals("run-settled").count()).toBe(0)
  })

  it("reports an engine refusal without stamping the settled run", async () => {
    await seedSettled()
    registerRunRetryHandler("workflow", async () => {
      throw new Error("deployment gone")
    })

    const result = await executeRunControlCommand(retryCommand())

    expect(result).toMatchObject({ accepted: false, reason: "source_rejected" })
    expect((await getDb().executionRuns.get("run-settled"))?.retry).toBeUndefined()
  })
})

describe("WP4 interrupt authority", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    await createExecutionRun({
      id: "wp4",
      kind: "agent-turn",
      sourceId: "turn",
      title: "Agent",
      status: "running",
      initiator: { remoteUserId: "owner" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
  })
  const command = (key: string): RunControlCommand => ({
    runId: "wp4",
    action: "approve",
    interruptId: "wp4-int",
    expectedRevision: 1,
    idempotencyKey: key,
    actor: { remoteUserId: "owner" },
  })
  const arm = async (type: "tool_approval" | "bot_approval" = "bot_approval") =>
    createRunInterrupt({
      id: "wp4-int",
      runId: "wp4",
      type,
      title: "Allow",
      status: "pending",
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    })
  const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }
  const resolutions = async () =>
    (await getDb().executionRunEvents.toArray()).filter(
      (e) => e.type === "interrupt.resolved" || e.type === "interrupt.expired"
    )

  it("binds every session-backed tool approval at the shared creation seam", async () => {
    await getDb().executionRuns.update("wp4", { sessionId: "child-session" })
    await getDb().agentTeamChildRuns.add({
      id: "child",
      runId: "team",
      teamId: "team",
      teammateId: "mate",
      taskId: "task",
      repositoryId: "repo",
      status: "running",
      attempt: 1,
      sessionId: "child-session",
      dispatchEpoch: 7,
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
    expect(await arm("tool_approval")).toMatchObject({ childRunId: "child", dispatchEpoch: 7 })
    expect(await getDb().executionRunInterrupts.get("wp4-int")).toMatchObject({
      childRunId: "child",
      dispatchEpoch: 7,
    })
  })

  it.each(["missing", "moved"])("refuses a %s child as stale before its handler", async (state) => {
    await arm()
    if (state === "moved")
      await getDb().agentTeamChildRuns.add({
        id: "gone",
        runId: "team",
        teamId: "team",
        taskId: "task",
        teammateId: "mate",
        repositoryId: "repo",
        status: "running",
        attempt: 2,
        dispatchEpoch: 2,
        createdAt: 1,
        updatedAt: 2,
        resourceUsage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallTimeMs: 0,
          toolTimeMs: 0,
          attempts: 2,
          failures: 0,
        },
      })
    await getDb().executionRunInterrupts.update("wp4-int", { childRunId: "gone", dispatchEpoch: 1 })
    const handler = jest.fn(async () => undefined)
    const off = registerRunControlHandler("agent-turn", handler)
    try {
      expect(await executeRunControlCommand(command("stale"))).toMatchObject({
        accepted: false,
        reason: "interrupt_stale",
      })
      expect(handler).not.toHaveBeenCalled()
      expect(await getDb().executionRunInterrupts.get("wp4-int")).toMatchObject({
        status: "expired",
      })
      expect(await resolutions()).toHaveLength(1)
    } finally {
      off()
    }
  })

  it("admits one persisted decision across process-local locks and expiry", async () => {
    await arm()
    const entered = deferred(),
      finish = deferred()
    const handler = jest.fn(async () => {
      entered.resolve()
      await finish.promise
    })
    const off = registerRunControlHandler("agent-turn", handler)
    try {
      const first = executeRunControlCommandUnlocked(command("first"))
      await entered.promise
      expect(await executeRunControlCommandUnlocked(command("second"))).toMatchObject({
        accepted: false,
        reason: "interrupt_resolved",
      })
      await resolveRunInterruptFromSource("wp4", "wp4-int", "deny")
      await expireRunInterruptFromSource("wp4", "wp4-int")
      expect(await getDb().executionRunInterrupts.get("wp4-int")).toMatchObject({
        status: "pending",
      })
      finish.resolve()
      expect(await first).toMatchObject({ accepted: true })
      expect(handler).toHaveBeenCalledTimes(1)
      expect(await resolutions()).toHaveLength(1)
    } finally {
      finish.resolve()
      off()
    }
  })

  it("projects the waiter's IM winner over an in-flight desktop claim", async () => {
    await arm("tool_approval")
    const entered = deferred(),
      finish = deferred()
    let effects = 0
    const { awaitApproval, resolveApproval } =
      await import("@/lib/ai/agent/execution/hitl/approval-registry")
    const waiter = awaitApproval("wp4-session", "wp4-request").then((decision) => {
      effects += 1
      return decision
    })
    const off = registerRunControlHandler("agent-turn", async () => {
      entered.resolve()
      await finish.promise
      if (!resolveApproval("wp4-session", "wp4-request", { decision: "allow" }))
        throw new Error("waiter already resolved")
    })
    try {
      const desktop = executeRunControlCommandUnlocked(command("desktop"))
      await entered.promise
      expect(resolveApproval("wp4-session", "wp4-request", { decision: "deny" })).toBe(true)
      await waiter
      await resolveRunInterruptFromSource("wp4", "wp4-int", "deny")
      finish.resolve()
      expect(await desktop).toMatchObject({ accepted: false, reason: "interrupt_resolved" })
      expect(effects).toBe(1)
      expect(await getDb().executionRunInterrupts.get("wp4-int")).toMatchObject({
        status: "denied",
      })
      expect(await resolutions()).toHaveLength(1)
    } finally {
      finish.resolve()
      off()
    }
  })

  it("releases a failed handler's claim so a later answer can succeed", async () => {
    await arm()
    const handler = jest
      .fn()
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValue(undefined)
    const off = registerRunControlHandler("agent-turn", handler)
    try {
      expect(await executeRunControlCommand(command("fail"))).toMatchObject({ accepted: false })
      expect((await getDb().executionRunInterrupts.get("wp4-int"))?.decidingClaim).toBeUndefined()
      const revision = (await getDb().executionRuns.get("wp4"))!.currentRevision
      expect(
        await executeRunControlCommand({ ...command("retry"), expectedRevision: revision })
      ).toMatchObject({ accepted: true })
      expect(await resolutions()).toHaveLength(1)
    } finally {
      off()
    }
  })

  it("lets expiry win before a decision without running its handler", async () => {
    await arm()
    const handler = jest.fn(async () => undefined)
    const off = registerRunControlHandler("agent-turn", handler)
    try {
      await expireRunInterruptFromSource("wp4", "wp4-int")
      const revision = (await getDb().executionRuns.get("wp4"))!.currentRevision
      expect(
        await executeRunControlCommand({ ...command("late"), expectedRevision: revision })
      ).toMatchObject({ accepted: false, reason: "interrupt_resolved" })
      expect(handler).not.toHaveBeenCalled()
      expect(await resolutions()).toHaveLength(1)
    } finally {
      off()
    }
  })

  it("renews a slow live handler beyond five minutes and refuses takeover", async () => {
    await arm()
    await getDb().executionRunInterrupts.update("wp4-int", { expiresAt: Date.now() + 3_600_000 })
    const entered = deferred(),
      finish = deferred()
    const off = registerRunControlHandler("agent-turn", async () => {
      entered.resolve()
      await finish.promise
    })
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] })
    let first: ReturnType<typeof executeRunControlCommandUnlocked> | undefined
    try {
      first = executeRunControlCommandUnlocked(command("slow"))
      await entered.promise
      const original = (await getDb().executionRunInterrupts.get("wp4-int"))!.decidingClaim!
      expect(original.ownerId).toEqual(expect.any(String))
      await jest.advanceTimersByTimeAsync(6 * 60_000)
      const live = (await getDb().executionRunInterrupts.get("wp4-int"))!.decidingClaim!
      expect(live.renewedAt! - original.at).toBeGreaterThanOrEqual(5 * 60_000)
      await recoverPendingRunInterrupts()
      expect((await getDb().executionRunInterrupts.get("wp4-int"))?.decidingClaim?.token).toBe(
        original.token
      )
      const revision = (await getDb().executionRuns.get("wp4"))!.currentRevision
      expect(
        await executeRunControlCommandUnlocked({
          ...command("takeover"),
          expectedRevision: revision,
        })
      ).toMatchObject({ accepted: false, reason: "interrupt_resolved" })
      finish.resolve()
      expect(await first).toMatchObject({ accepted: true })
    } finally {
      finish.resolve()
      await first
      jest.useRealTimers()
      off()
    }
  })

  it("lets a second decider replace a dead owner's expired heartbeat", async () => {
    await arm()
    const now = Date.now()
    await getDb().executionRunInterrupts.update("wp4-int", {
      decidingClaim: {
        token: "dead",
        ownerId: "dead-process",
        action: "deny",
        at: now - 600_000,
        renewedAt: now - 181_000,
      },
    })
    const handler = jest.fn(async () => undefined)
    const off = registerRunControlHandler("agent-turn", handler)
    try {
      expect(await executeRunControlCommandUnlocked(command("new-owner"))).toMatchObject({
        accepted: true,
      })
      expect(handler).toHaveBeenCalledTimes(1)
    } finally {
      off()
    }
  })

  it("releases only abandoned claims at startup", async () => {
    await arm()
    const now = Date.now()
    await getDb().executionRunInterrupts.update("wp4-int", {
      decidingClaim: {
        token: "crashed",
        ownerId: "dead-process",
        action: "approve",
        at: now - 600_000,
        renewedAt: now - 181_000,
      },
    })
    await recoverPendingRunInterrupts(now)
    expect((await getDb().executionRunInterrupts.get("wp4-int"))?.decidingClaim).toBeUndefined()
    await getDb().executionRunInterrupts.update("wp4-int", {
      decidingClaim: { token: "live", action: "approve", at: now },
    })
    await recoverPendingRunInterrupts(now)
    expect((await getDb().executionRunInterrupts.get("wp4-int"))?.decidingClaim?.token).toBe("live")
  })

  it("W01: startup recovery expires dead waiter-backed agent-turn interrupts and offers resume/stop", async () => {
    await arm("tool_approval")
    const now = Date.now()
    await recoverPendingRunInterrupts(now)
    const interrupt = await getDb().executionRunInterrupts.get("wp4-int")
    expect(interrupt?.status).toBe("expired")
    const run = await getDb().executionRuns.get("wp4")
    expect(run?.status).toBe("recovery_required")
    expect(run?.latestSnapshot?.allowedActions).toEqual(["resume", "stop", "open_details"])
  })

  it("B04: startup recovery expires a dead process's fresh tool_approval claim without waiting 3 minutes", async () => {
    await arm("tool_approval")
    const now = Date.now()
    await getDb().executionRunInterrupts.update("wp4-int", {
      decidingClaim: {
        token: "crashed-fast",
        ownerId: "previous-dead-process",
        action: "approve",
        at: now - 5_000,
        renewedAt: now - 1_000,
      },
    })
    await recoverPendingRunInterrupts(now)
    const interrupt = await getDb().executionRunInterrupts.get("wp4-int")
    expect(interrupt?.status).toBe("expired")
    expect(interrupt?.decidingClaim).toBeUndefined()
    const run = await getDb().executionRuns.get("wp4")
    expect(run?.status).toBe("recovery_required")
  })

  it("leaves a launched turn to its own reconciliation, and only withdraws a dead one's question", async () => {
    const { __resetChildRunOwnershipForTesting, holdChildRunOwnership, inProcessOwnership } =
      await import("./child-run-ownership")
    const { semanticRunEvent } = await import("@/lib/db/execution-runs")
    await getDb().executionRunEvents.put({
      ...semanticRunEvent("run.started", { launchedBy: "child-run" }, { ts: 1 }),
      id: "execution-event:wp4:tool-entry:wp4",
      runId: "wp4",
      revision: 0,
    } as never)
    await arm("tool_approval")
    // No Web Locks in this environment: nobody can say whether the turn runs.
    await recoverPendingRunInterrupts()
    expect((await getDb().executionRunInterrupts.get("wp4-int"))?.status).toBe("pending")
    __resetChildRunOwnershipForTesting(inProcessOwnership())
    try {
      const release = await holdChildRunOwnership("wp4")
      await recoverPendingRunInterrupts()
      expect((await getDb().executionRunInterrupts.get("wp4-int"))?.status).toBe("pending")
      release()
      await recoverPendingRunInterrupts()
      expect((await getDb().executionRunInterrupts.get("wp4-int"))?.status).toBe("expired")
      expect((await getDb().executionRuns.get("wp4"))?.status).not.toBe("recovery_required")
    } finally {
      __resetChildRunOwnershipForTesting()
    }
  })

  it("B04: expires an already-past-deadline tool_approval that still holds a dead process's fresh claim", async () => {
    await arm("tool_approval")
    const now = Date.now()
    await getDb().executionRunInterrupts.update("wp4-int", {
      expiresAt: now - 1_000,
      decidingClaim: {
        token: "crashed-expired",
        ownerId: "previous-dead-process",
        action: "approve",
        at: now - 5_000,
        renewedAt: now - 1_000,
      },
    })
    await recoverPendingRunInterrupts(now)
    const interrupt = await getDb().executionRunInterrupts.get("wp4-int")
    expect(interrupt?.status).toBe("expired")
    expect(interrupt?.decidingClaim).toBeUndefined()
  })

  it("B04: leaves a foreign fresh tool_approval claim untouched when releaseForeignWaiterClaims is false", async () => {
    await arm("tool_approval")
    const now = Date.now()
    await getDb().executionRunInterrupts.update("wp4-int", {
      decidingClaim: {
        token: "tab-a-live",
        ownerId: "other-live-tab",
        action: "approve",
        at: now - 2_000,
        renewedAt: now - 1_000,
      },
    })
    await recoverPendingRunInterrupts(now, { releaseForeignWaiterClaims: false })
    const interrupt = await getDb().executionRunInterrupts.get("wp4-int")
    expect(interrupt?.status).toBe("pending")
    expect(interrupt?.decidingClaim?.token).toBe("tab-a-live")
    const run = await getDb().executionRuns.get("wp4")
    expect(run?.status).not.toBe("recovery_required")
  })

  it("B04: leaves an unclaimed non-expired tool_approval untouched when releaseForeignWaiterClaims is false", async () => {
    await arm("tool_approval")
    const now = Date.now()
    await recoverPendingRunInterrupts(now, { releaseForeignWaiterClaims: false })
    const interrupt = await getDb().executionRunInterrupts.get("wp4-int")
    expect(interrupt?.status).toBe("pending")
    const run = await getDb().executionRuns.get("wp4")
    expect(run?.status).not.toBe("recovery_required")
  })
})

describe("hashed safeStableActivityId interrupt resolution", () => {
  it("forwards the canonical raw interrupt.id to the handler when callers send a hashed token", async () => {
    const { safeStableActivityId } = await import("./run-activity")
    const longSessionId = `s_agent_turn_${"a".repeat(64)}`
    const runId = `execution:tool:${"1".repeat(36)}`
    const rawInterruptId = `tool-interrupt:${runId}:${"2".repeat(36)}`
    const hashedId = safeStableActivityId(rawInterruptId)
    expect(hashedId).not.toBe(rawInterruptId)
    expect(hashedId).toMatch(/^opaque-/)

    await createExecutionRun({
      id: runId,
      kind: "agent-turn",
      sourceId: runId,
      sessionId: longSessionId,
      title: "Bot turn",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await createRunInterrupt({
      id: rawInterruptId,
      runId,
      type: "tool_approval",
      status: "pending",
      title: "Approve Bash",
      toolName: "Bash",
      requestDigest: "req-1",
      createdAt: 10,
      expiresAt: Date.now() + 60_000,
    })

    const receivedInterruptIds: Array<string | undefined> = []
    const unregister = registerRunControlHandler("agent-turn", async (cmd) => {
      receivedInterruptIds.push(cmd.interruptId)
      const row = cmd.interruptId
        ? await getDb().executionRunInterrupts.get(cmd.interruptId)
        : undefined
      if (!row) throw new Error("Agent permission request cannot be resumed")
    })
    try {
      const current = (await getDb().executionRuns.get(runId))!
      const result = await executeRunControlCommand(
        {
          runId,
          action: "approve",
          idempotencyKey: "cockpit:hashed-approve:1",
          expectedRevision: current.currentRevision,
          actor: { remoteUserId: "operator-1" },
          interruptId: hashedId,
        },
        { operatorIds: ["operator-1"] }
      )
      expect(result.accepted).toBe(true)
      expect(receivedInterruptIds).toEqual([rawInterruptId])
      expect((await getDb().executionRunInterrupts.get(rawInterruptId))?.status).toBe("approved")
    } finally {
      unregister()
    }
  })

  it("resolves hashed interrupt IDs on job resume commands too", async () => {
    const { safeStableActivityId } = await import("./run-activity")
    const runId = `execution:job:${"3".repeat(36)}`
    const rawInterruptId = `external-task-pause:${runId}:${"4".repeat(48)}`
    const hashedId = safeStableActivityId(rawInterruptId)
    expect(hashedId).toMatch(/^opaque-/)

    await createExecutionRun({
      id: runId,
      kind: "job",
      sourceId: "job-1",
      title: "External task",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await createRunInterrupt({
      id: rawInterruptId,
      runId,
      type: "tool_approval",
      status: "pending",
      title: "Continue external job",
      subject: { externalTaskPause: { reason: "auth-required" } },
      createdAt: 10,
      expiresAt: Date.now() + 60_000,
    })

    const receivedInterruptIds: Array<string | undefined> = []
    const unregister = registerRunControlHandler("job", async (cmd) => {
      receivedInterruptIds.push(cmd.interruptId)
    })
    try {
      const current = (await getDb().executionRuns.get(runId))!
      const result = await executeRunControlCommand(
        {
          runId,
          action: "resume",
          idempotencyKey: "cockpit:hashed-job-resume:1",
          expectedRevision: current.currentRevision,
          actor: { remoteUserId: "operator-1" },
          interruptId: hashedId,
        },
        { operatorIds: ["operator-1"] }
      )
      expect(result.accepted).toBe(true)
      expect(receivedInterruptIds).toEqual([rawInterruptId])
    } finally {
      unregister()
    }
  })
})
