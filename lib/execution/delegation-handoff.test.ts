/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import {
  getExecutionRun,
  listExecutionRunEvents,
  putExecutionRunBinding,
} from "@/lib/db/execution-runs"

import { acceptDelegation, reviseDelegationPlan } from "./delegation"
import {
  buildDelegationHandoffBrief,
  handOffDelegationToHuman,
  markOverdueParkedInterrupts,
  renderHandoffBrief,
  type DelegationHandoffBrief,
  resumeDelegationHandoff,
} from "./delegation-handoff"
import { recoverPendingRunInterrupts } from "./run-control"

const setAssignee = jest.fn(async () => undefined)
jest.mock("@/lib/db/conversation-overrides", () => ({
  setAssignee: (...args: unknown[]) => setAssignee(...(args as [])),
  readForResolution: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: jest.fn(async () => undefined),
}))

async function bind(runId: string): Promise<void> {
  const now = Date.now()
  await putExecutionRunBinding({
    id: `binding:${runId}`,
    runId,
    adapterId: "adapter-1",
    conversationKey: "adapter-1:conv-1",
    status: "active",
    deliveryMode: "native",
    lastProjectedRevision: 0,
    createdAt: now,
    updatedAt: now,
  })
}

describe("delegation handoff", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  it("builds the brief out of what the run already knows", async () => {
    const { runId } = await acceptDelegation({
      delegationId: "d-1",
      title: "Migrate the billing service",
      initiator: { displayName: "Dana", remoteUserId: "u-dana" },
      milestones: [
        { id: "m1", title: "Inventory the callers" },
        { id: "m2", title: "Write the shim" },
        { id: "m3", title: "Cut over" },
      ],
    })
    await reviseDelegationPlan({
      runId,
      version: 2,
      milestones: [
        { id: "m1", title: "Inventory the callers" },
        { id: "m2", title: "Write the shim" },
        { id: "m3", title: "Cut over" },
      ],
    })
    const { runEventJournal, semanticRunEvent } = await import("@/lib/db/execution-runs")
    await runEventJournal.append(
      runId,
      semanticRunEvent("step.completed", {
        stepId: "m1",
        title: "Inventory the callers",
        safeTitle: true,
      })
    )
    await runEventJournal.append(
      runId,
      semanticRunEvent("step.started", { stepId: "m2", title: "Write the shim", safeTitle: true })
    )

    const brief = await buildDelegationHandoffBrief(runId)

    expect(brief?.requestedBy?.displayName).toBe("Dana")
    expect(brief?.done.map((step) => step.title)).toEqual(["Inventory the callers"])
    expect(brief?.inFlight.map((step) => step.title)).toEqual(["Write the shim"])
    expect(brief?.notStarted.map((step) => step.title)).toEqual(["Cut over"])
  })

  it("keeps the last failure message out of the IM rendering", async () => {
    // `snapshot.error` is the last failure message and can carry a stack. The
    // stopped-run note every platform receives already refuses to print it, and
    // a brief that leaks it would undo that on twelve platforms at once.
    const { runId } = await acceptDelegation({ delegationId: "d-2", title: "Task" })
    const { runEventJournal, semanticRunEvent } = await import("@/lib/db/execution-runs")
    await runEventJournal.append(
      runId,
      semanticRunEvent("run.waiting", { reason: "Needs a decision" })
    )
    const brief = (await buildDelegationHandoffBrief(runId))!
    const withError = {
      ...brief,
      blockedOn: { ...brief.blockedOn, error: "at Object.<anonymous>" },
    }

    expect(renderHandoffBrief(withError, { imSafe: true })).not.toContain("at Object.<anonymous>")
    expect(renderHandoffBrief(withError)).toContain("at Object.<anonymous>")
  })

  it("lets someone with only the brief find the result, the owner and the next step (G07)", async () => {
    const { runId } = await acceptDelegation({
      delegationId: "d-brief",
      title: "Task",
      milestones: [{ id: "m1", title: "Cut over" }],
    })
    await bind(runId)
    let brief: DelegationHandoffBrief | undefined
    await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", label: "Dana" },
      deliverBrief: async (input) => {
        brief = input.brief
      },
    })
    expect(brief?.heldBy).toBe("Dana")
    // The handoff is not itself a question to answer.
    expect(brief?.awaitingDecision).toBeUndefined()

    const artifact = (over: object) => ({ id: "a", title: "Tests", ...over })
    const done = {
      ...brief!,
      artifacts: [
        artifact({ title: "PR", url: "https://github.com/acme/app/pull/7" }),
        artifact({ title: "Notes", url: "/Users/dana/notes.md" }),
        artifact({
          kind: "verification",
          verification: { conclusion: "failed", passed: 3, failed: 1, skipped: 0, total: 4 },
        }),
      ],
    } as DelegationHandoffBrief
    const text = renderHandoffBrief(done, { imSafe: true })
    expect(text).toContain("Now with Dana")
    expect(text).toContain("  - PR: https://github.com/acme/app/pull/7")
    expect(text).toContain("  - Tests (failed 3/4)")
    expect(text).not.toContain("/Users/dana")
    expect(text).toContain("Next: Fix: Tests")
    expect(renderHandoffBrief(brief!)).toContain("Next: Start: Cut over")
    expect(renderHandoffBrief({ ...brief!, notStarted: [] }, { zh: true })).toContain(
      "下一步：核对结果"
    )
    expect(
      renderHandoffBrief({
        ...brief!,
        awaitingDecision: {
          id: "i",
          title: "Which region?",
          type: "delivery_decision",
          createdAt: 1,
          expiresAt: 2,
        },
      })
    ).toContain("Next: Decide: Which region?")
  })

  it("parks the delegation without terminating it", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-3", title: "Task" })
    await bind(runId)
    const deliverBrief = jest.fn(async () => undefined)

    const outcome = await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", id: "u-dana", label: "Dana" },
      deliverBrief,
    })

    expect(outcome.handedOff).toBe(true)
    const run = await getExecutionRun(runId)
    // Still open — the commitment did not end, it changed hands.
    expect(["waiting", "running"]).toContain(run?.status)
    expect(deliverBrief).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `delegation-handoff:${runId}:${outcome.interruptId}`,
      })
    )
    expect(setAssignee).toHaveBeenCalledWith(
      "adapter-1:conv-1",
      { kind: "human", id: "u-dana", label: "Dana" },
      expect.objectContaining({ via: "delegation-handoff" })
    )
  })

  it("assigns the chat the task lives in now, never one it has left", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-moved", title: "Task" })
    const row = {
      runId,
      adapterId: "adapter-1",
      deliveryMode: "native" as const,
      lastProjectedRevision: 0,
      createdAt: 1,
    }
    await putExecutionRunBinding({
      ...row,
      id: "a-left",
      conversationKey: "adapter-1:left",
      status: "disabled",
      updatedAt: 9,
    })
    await putExecutionRunBinding({
      ...row,
      id: "b-now",
      conversationKey: "adapter-1:now",
      status: "degraded",
      updatedAt: 5,
    })
    const { interruptId } = await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", id: "u-dana", label: "Dana" },
    })
    await resumeDelegationHandoff({ runId, interruptId: interruptId! })
    expect(setAssignee.mock.calls.map(([key]: unknown[]) => key)).toEqual([
      "adapter-1:now",
      "adapter-1:now",
    ])
  })

  it("refuses a second handoff instead of stacking two owners", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-4", title: "Task" })
    await bind(runId)
    await handOffDelegationToHuman({ runId, assignee: { kind: "human", label: "Dana" } })

    const second = await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", label: "Sam" },
    })
    expect(second).toEqual({ handedOff: false, reason: "already_handed_off" })
  })

  it("compensates when assigning fails, rather than parking on a person nobody told", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-5", title: "Task" })
    await bind(runId)
    setAssignee.mockRejectedValueOnce(new Error("write failed"))

    await expect(
      handOffDelegationToHuman({ runId, assignee: { kind: "human", label: "Dana" } })
    ).rejects.toThrow("write failed")

    const interrupts = await getDb().executionRunInterrupts.toArray()
    expect(interrupts.every((interrupt) => interrupt.status !== "pending")).toBe(true)
    const types = (await listExecutionRunEvents(runId)).map((event) => event.type)
    expect(types).toContain("run.resumed")
  })

  it("hands back by resolving the interrupt and clearing the assignee", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-6", title: "Task" })
    await bind(runId)
    const { interruptId } = await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", label: "Dana" },
    })

    const result = await resumeDelegationHandoff({ runId, interruptId: interruptId! })

    expect(result.resumed).toBe(true)
    expect((await getDb().executionRunInterrupts.get(interruptId!))?.status).toBe("approved")
    // Clearing the assignee is what runs `setAssignee`'s own restore path for
    // the mode and routing the assignment had overridden.
    expect(setAssignee).toHaveBeenLastCalledWith(
      "adapter-1:conv-1",
      null,
      expect.objectContaining({ via: "delegation-handoff-return" })
    )
  })

  it("hands back an overdue handoff as approved, never expired (ADR-0264 §4)", async () => {
    // The SLA makes the person late, not absent: handing the work back after
    // it must resolve the handoff, not expire it out from under the person.
    const { runId } = await acceptDelegation({ delegationId: "d-late", title: "Task" })
    await bind(runId)
    const { interruptId } = await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", label: "Dana" },
      slaMs: 1,
      now: 1_000,
    })

    const result = await resumeDelegationHandoff({ runId, interruptId: interruptId!, now: 60_000 })

    expect(result.resumed).toBe(true)
    expect((await getDb().executionRunInterrupts.get(interruptId!))?.status).toBe("approved")
    const types = (await listExecutionRunEvents(runId)).map((event) => event.type)
    expect(types).not.toContain("interrupt.expired")
  })

  it("marks an overdue handoff instead of expiring it out from under the person", async () => {
    // Expiring would silently un-assign work someone still owns and resume an
    // agent on a task they are mid-way through.
    const { runId } = await acceptDelegation({ delegationId: "d-7", title: "Task" })
    await bind(runId)
    const { interruptId } = await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", label: "Dana" },
      slaMs: 1,
      now: 1_000,
    })

    await recoverPendingRunInterrupts(10_000)

    expect((await getDb().executionRunInterrupts.get(interruptId!))?.status).toBe("pending")
    const types = (await listExecutionRunEvents(runId)).map((event) => event.type)
    expect(types).toContain("run.degraded")

    // Idempotent: a second sweep says it once, not once per tick.
    const marked = await markOverdueParkedInterrupts(20_000)
    expect(marked).toBe(1)
    const degraded = (await listExecutionRunEvents(runId)).filter(
      (event) => event.type === "run.degraded"
    )
    expect(degraded).toHaveLength(1)
  })

  it("D12-04: rejects approve/deny against human_handoff, admits bound assignee on resume, and emits resume/stop actions", async () => {
    const { executeRunControlCommand } = await import("./run-control")
    const { installExecutionRunControlHandlers } = await import("./control-handlers")
    const installed = installExecutionRunControlHandlers()
    try {
      const { runId } = await acceptDelegation({
        delegationId: "d-d1204",
        title: "Customer escalation",
        initiator: { remoteUserId: "ou_owner" },
      })
      await bind(runId)
      const { interruptId } = await handOffDelegationToHuman({
        runId,
        assignee: { kind: "human", id: "ou_bob", label: "Bob" },
        actor: { remoteUserId: "ou_owner" },
      })
      const parked = await getDb().executionRuns.get(runId)
      // Reducer must offer resume/stop, NEVER approve/deny, for human_handoff.
      expect(parked?.latestSnapshot?.allowedActions).toEqual(["resume", "stop", "open_details"])

      // Generic approve/deny must NOT consume human_handoff or clear assignment silently.
      const denied = await executeRunControlCommand({
        runId,
        action: "approve",
        interruptId: interruptId!,
        expectedRevision: parked!.currentRevision,
        idempotencyKey: "d1204-bad-approve",
        actor: { remoteUserId: "ou_owner" },
      })
      expect(denied).toMatchObject({ accepted: false, reason: "unsupported_for_kind" })
      expect((await getDb().executionRunInterrupts.get(interruptId!))?.status).toBe("pending")

      // The bound human assignee (`ou_bob`, NOT the original initiator) is authorized to resume/hand back.
      const latestRev = (await getDb().executionRuns.get(runId))!.currentRevision
      const handedBack = await executeRunControlCommand({
        runId,
        action: "resume",
        interruptId: interruptId!,
        expectedRevision: latestRev,
        idempotencyKey: "d1204-bob-resume",
        actor: { remoteUserId: "ou_bob" },
      })
      expect(handedBack.accepted).toBe(true)
      expect((await getDb().executionRunInterrupts.get(interruptId!))?.status).toBe("approved")
    } finally {
      installed.dispose()
    }
  })

  it("serializes concurrent handOffDelegationToHuman calls so only one wins (ADV03)", async () => {
    const { runId } = await acceptDelegation({ delegationId: "adv03-concurrent", title: "Task" })
    await bind(runId)
    const deliverBrief = jest.fn(async () => undefined)
    const [first, second] = await Promise.all([
      handOffDelegationToHuman({
        runId,
        now: 1000,
        assignee: { kind: "human", id: "u-dana", label: "Dana" },
        deliverBrief,
      }),
      handOffDelegationToHuman({
        runId,
        now: 1001,
        assignee: { kind: "human", id: "u-sam", label: "Sam" },
        deliverBrief,
      }),
    ])
    expect([first.handedOff, second.handedOff].sort()).toEqual([false, true])
    const loser = first.handedOff ? second : first
    expect(loser.reason).toBe("already_handed_off")
    const rows = await getDb()
      .executionRunInterrupts.where("[runId+status]")
      .equals([runId, "pending"])
      .toArray()
    expect(rows.filter((row) => row.type === "human_handoff")).toHaveLength(1)
    expect(deliverBrief).toHaveBeenCalledTimes(1)
    expect(setAssignee).toHaveBeenCalledTimes(1)
  })

  it("keeps the human_handoff interrupt pending if clearing routing fails so handback can retry (ADV03)", async () => {
    const { runId } = await acceptDelegation({ delegationId: "adv03-handback", title: "Task" })
    await bind(runId)
    const { interruptId } = await handOffDelegationToHuman({
      runId,
      assignee: { kind: "human", id: "u-dana", label: "Dana" },
    })
    setAssignee.mockRejectedValueOnce(new Error("routing store unavailable"))
    await expect(resumeDelegationHandoff({ runId, interruptId: interruptId! })).rejects.toThrow(
      "routing store unavailable"
    )
    expect(await getDb().executionRunInterrupts.get(interruptId!)).toMatchObject({
      status: "pending",
    })
    // Retry clears routing and approves the interrupt cleanly.
    await expect(resumeDelegationHandoff({ runId, interruptId: interruptId! })).resolves.toEqual({
      resumed: true,
    })
    expect(await getDb().executionRunInterrupts.get(interruptId!)).toMatchObject({
      status: "approved",
    })
    expect(setAssignee).toHaveBeenLastCalledWith(
      "adapter-1:conv-1",
      null,
      expect.objectContaining({ via: "delegation-handoff-return" })
    )
  })

  it("clears assignee, closes pending human_handoff, and settles as cancelled on Stop (ADV03)", async () => {
    const { executeRunControlCommand } = await import("./run-control")
    const { installExecutionRunControlHandlers } = await import("./control-handlers")
    const { maybeSettleDelegation } = await import("./delegation-bridge")
    const installed = installExecutionRunControlHandlers()
    try {
      const actor = { remoteUserId: "ou-owner" }
      const { runId } = await acceptDelegation({
        delegationId: "adv03-stop",
        title: "Stop parked handoff",
        initiator: actor,
      })
      await bind(runId)
      const { interruptId } = await handOffDelegationToHuman({
        runId,
        assignee: { kind: "human", id: "ou-assignee", label: "Assignee" },
        actor,
      })
      const parked = (await getExecutionRun(runId))!
      await expect(
        executeRunControlCommand({
          runId,
          action: "stop",
          idempotencyKey: "adv03-stop-cmd",
          expectedRevision: parked.currentRevision,
          actor,
        })
      ).resolves.toMatchObject({ accepted: true })

      expect(setAssignee).toHaveBeenLastCalledWith(
        "adapter-1:conv-1",
        null,
        expect.objectContaining({ via: "delegation-handoff-stop" })
      )
      expect(await getDb().executionRunInterrupts.get(interruptId!)).toMatchObject({
        status: "expired",
      })
      await expect(maybeSettleDelegation(runId)).resolves.toBe(true)
      expect(await getExecutionRun(runId)).toMatchObject({ status: "cancelled" })
    } finally {
      installed.dispose()
    }
  })

  it("refuses human handoff when an active child cannot be paused or stopped (O3)", async () => {
    const { createExecutionRun } = await import("@/lib/db/execution-runs")
    const actor = { displayName: "Dana", remoteUserId: "u-dana" }
    const { runId } = await acceptDelegation({
      delegationId: "o3-unstoppable",
      title: "Live child task",
      initiator: actor,
    })
    const childId = "execution:job:unstoppable-child"
    await createExecutionRun({
      id: childId,
      kind: "job",
      sourceId: "unstoppable-child",
      parentRunId: runId,
      title: "Unstoppable child",
      initiator: actor,
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await bind(runId)
    const deliverBrief = jest.fn(async () => undefined)
    const outcome = await handOffDelegationToHuman({
      runId,
      actor,
      assignee: { kind: "human", id: "u-taylor", label: "Taylor" },
      deliverBrief,
    })
    expect(outcome).toEqual({
      handedOff: false,
      reason: "child_stop_failed",
      blockedChildIds: [childId],
    })
    expect(deliverBrief).not.toHaveBeenCalled()
    expect(setAssignee).not.toHaveBeenCalled()
    expect(
      await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([runId, "pending"])
        .count()
    ).toBe(0)

    // Also blocks handoff when a paused child owns a still-running grandchild (O3 subtree check).
    const { runId: nestedRoot } = await acceptDelegation({
      delegationId: "o3-nested-grandchild",
      title: "Nested live grandchild",
      initiator: actor,
    })
    await createExecutionRun({
      id: "execution:team:paused-child",
      kind: "team",
      sourceId: "paused-child",
      parentRunId: nestedRoot,
      title: "Paused child",
      initiator: actor,
      status: "paused",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await createExecutionRun({
      id: "execution:job:live-grandchild",
      kind: "job",
      sourceId: "live-grandchild",
      parentRunId: "execution:team:paused-child",
      title: "Live grandchild",
      initiator: actor,
      status: "running",
      currentRevision: 0,
      startedAt: 2,
      updatedAt: 2,
    })
    await bind(nestedRoot)
    const nestedOutcome = await handOffDelegationToHuman({
      runId: nestedRoot,
      actor,
      assignee: { kind: "human", id: "u-taylor", label: "Taylor" },
      deliverBrief,
    })
    expect(nestedOutcome).toEqual({
      handedOff: false,
      reason: "child_stop_failed",
      blockedChildIds: ["execution:job:live-grandchild"],
    })
  })
})
