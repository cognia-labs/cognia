/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import type { ChatSession } from "@cognia/agent-config-types"

import { getDb } from "@/lib/db/schema"
import {
  createExecutionRun,
  getExecutionRun,
  listExecutionRunEvents,
} from "@/lib/db/execution-runs"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "./acting-authority"

import {
  acceptDelegation,
  adoptIntoDelegation,
  delegationExecutionRunId,
  hasActiveDelegationChild,
  listDelegationChildren,
  reviseDelegationPlan,
  settleDelegation,
  currentDelegationAttempts,
} from "./delegation"

jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: jest.fn(async () => ({
    deliveryTarget: { kind: "channel", channelId: "c-1" },
  })),
}))

jest.mock("@/lib/db/conversation-overrides", () => ({
  readForResolution: jest.fn(async () => undefined),
}))

function imSession(): ChatSession {
  return {
    id: "session-1",
    platformBinding: {
      adapterId: "adapter-1",
      conversationKey: "adapter-1:conv-1",
    },
  } as unknown as ChatSession
}

describe("delegation runs", () => {
  it("does not infer a local person from an unbound session", async () => {
    const { runId } = await acceptDelegation({
      delegationId: "external",
      title: "Automatic",
      session: { id: "plain" } as ChatSession,
    })
    expect((await getExecutionRun(runId))?.actingIdentity?.trigger).toBe("external-event")
  })
  it("is the asking run's child, with its identity, and refuses a parent with no row", async () => {
    const member = await startToolExecutionRun("room-1::char::ava::t1", {
      localAuthorization: LOCAL_PERSON_RUN,
    })
    const { runId } = await acceptDelegation({
      delegationId: "room-handoff:tu-1",
      title: "Builders",
      sessionId: "room-1",
      parentRunId: member.id,
    })
    const run = await getExecutionRun(runId)
    expect(run).toMatchObject({ parentRunId: member.id, kind: "delegation", sessionId: "room-1" })
    expect(run?.actingIdentity).toMatchObject({
      trigger: member.actingIdentity?.trigger,
      rootRunId: member.actingIdentity?.rootRunId ?? member.id,
    })
    await expect(
      acceptDelegation({ delegationId: "room-handoff:tu-2", title: "x", parentRunId: "gone" })
    ).rejects.toThrow(/parent gone not found/)
    expect(await getExecutionRun(delegationExecutionRunId("room-handoff:tu-2"))).toBeUndefined()
  })

  it("does not infer attempt replacement from timestamps or unrelated obligations", () => {
    const base = { kind: "workflow", currentRevision: 0, startedAt: 1, updatedAt: 1 } as const
    const children: import("@cognia/plugin-contract/types/execution/run").ExecutionRun[] = [
      { ...base, id: "a", sourceId: "a", title: "a", status: "failed" as const },
      {
        ...base,
        id: "b",
        sourceId: "b",
        title: "b",
        status: "completed" as const,
        replacesRunId: "a",
        obligationId: "different",
      },
    ]
    expect(currentDelegationAttempts(children)).toHaveLength(2)
    children[1].obligationId = "a"
    expect(currentDelegationAttempts(children).map((run) => run.id)).toEqual(["b"])
  })

  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  it("opens the card in the same tick it accepts, without waiting for a plan", async () => {
    // `createExecutionRun` emits no event, and the presentation runner gates on
    // `revision > lastProjectedRevision` — so a run created and left to plan
    // quietly is invisible for exactly as long as the person is wondering
    // whether their request was heard.
    const { runId, created } = await acceptDelegation({
      delegationId: "d-1",
      title: "Draft the migration plan",
      session: imSession(),
    })

    expect(created).toBe(true)
    expect(runId).toBe(delegationExecutionRunId("d-1"))
    const run = await getExecutionRun(runId)
    expect(run?.actingIdentity).toMatchObject({
      lane: "legacy",
      trigger: "requester",
      requesters: [],
      authorityRevision: 0,
    })
    expect(run?.kind).toBe("delegation")
    expect(run?.currentRevision).toBeGreaterThan(0)
    expect(run?.latestSnapshot?.status).toBe("running")

    const bindings = await getDb().executionRunBindings.where("runId").equals(runId).toArray()
    expect(bindings).toHaveLength(1)
    expect(bindings[0]?.conversationKey).toBe("adapter-1:conv-1")
  })

  it("carries a milestone skeleton onto the first projection when one exists", async () => {
    const { runId } = await acceptDelegation({
      delegationId: "d-2",
      title: "Ship the release",
      milestones: [
        { id: "m1", title: "Cut the branch" },
        { id: "m2", title: "Run the gates" },
      ],
    })

    const snapshot = (await getExecutionRun(runId))?.latestSnapshot
    expect(snapshot?.pendingSteps.map((step) => step.title)).toEqual([
      "Cut the branch",
      "Run the gates",
    ])
    // `trustworthy` is what lets a card print "0/2" instead of a bare count.
    expect(snapshot?.progress).toMatchObject({ completed: 0, total: 2, trustworthy: true })
  })

  it("treats a repeated accept as the same commitment, not a second card", async () => {
    const first = await acceptDelegation({ delegationId: "d-3", title: "Once" })
    const second = await acceptDelegation({ delegationId: "d-3", title: "Once" })

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.runId).toBe(first.runId)
    const runs = await getDb().executionRuns.toArray()
    expect(runs.filter((run) => run.kind === "delegation")).toHaveLength(1)
  })

  it("drops milestones a re-plan abandoned instead of leaving them on the card", async () => {
    const { runId } = await acceptDelegation({
      delegationId: "d-4",
      title: "Re-plan",
      milestones: [
        { id: "m1", title: "Old A" },
        { id: "m2", title: "Old B" },
      ],
    })

    await reviseDelegationPlan({
      runId,
      version: 2,
      milestones: [{ id: "m3", title: "New only" }],
    })

    const snapshot = (await getExecutionRun(runId))?.latestSnapshot
    expect(snapshot?.pendingSteps.map((step) => step.title)).toEqual(["New only"])
    expect(snapshot?.planVersion).toBe(2)
  })

  it("adopts a run that started before anyone knew it would be delegated", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-5", title: "Adopt" })
    await createExecutionRun({
      id: "execution:agent-turn:t-1",
      kind: "agent-turn",
      sourceId: "t-1",
      title: "The turn",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })

    expect(await adoptIntoDelegation("execution:agent-turn:t-1", runId)).toBe(true)
    // Idempotent: a reconciler re-running must not churn the row.
    expect(await adoptIntoDelegation("execution:agent-turn:t-1", runId)).toBe(false)
    expect(await adoptIntoDelegation(runId, runId)).toBe(false)

    const children = await listDelegationChildren(runId)
    expect(children.map((child) => child.id)).toEqual(["execution:agent-turn:t-1"])
    expect(await hasActiveDelegationChild(runId)).toBe(true)

    await getDb().executionRuns.update("execution:agent-turn:t-1", { status: "completed" })
    expect(await hasActiveDelegationChild(runId)).toBe(false)
  })

  it("refuses to reopen a settled commitment", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-6", title: "Done" })
    await settleDelegation({ runId, status: "completed", summary: "All finished" })
    const revisionAfterSettle = (await getExecutionRun(runId))?.currentRevision

    await settleDelegation({ runId, status: "failed" })

    const run = await getExecutionRun(runId)
    expect(run?.status).toBe("completed")
    expect(run?.currentRevision).toBe(revisionAfterSettle)
    const terminal = (await listExecutionRunEvents(runId)).filter((event) =>
      event.type.startsWith("run.")
    )
    expect(terminal.map((event) => event.type)).toEqual(["run.started", "run.completed"])
  })

  it("D12-01: promoteRunToDelegation atomically preserves fixed actingIdentity and leaves no orphan on failure", async () => {
    const { promoteRunToDelegation } = await import("./delegation")
    const { resolveRunAuthority } = await import("./run-authority")
    const { recordedRunMetadata } = await import("./acting-authority")

    const candidateId = "execution:agent-turn:d1201-live"
    await createExecutionRun({
      id: candidateId,
      ...recordedRunMetadata("requester", {
        runId: candidateId,
        requesters: [
          { kind: "platform", platform: "lark", adapterId: "lk-1", remoteUserId: "ou_alice" },
        ],
      }),
      kind: "agent-turn",
      sourceId: "d1201-live",
      title: "Long task",
      status: "running",
      currentRevision: 1,
      startedAt: 100,
      updatedAt: 100,
    })

    const promoted = await promoteRunToDelegation({
      candidateRunId: candidateId,
      title: "Delegated long task",
    })
    expect(promoted).toEqual({
      runId: `execution:delegation:${candidateId}`,
      created: true,
      adopted: true,
    })

    const parent = await getExecutionRun(promoted.runId)
    const child = await getExecutionRun(candidateId)
    expect(child?.parentRunId).toBe(promoted.runId)
    expect(parent?.actingIdentity?.rootRunId).toBe(promoted.runId)
    expect(child?.actingIdentity?.rootRunId).toBe(promoted.runId)
    // Future authority resolution under the promoted delegation succeeds cleanly without cycle/mismatch.
    await expect(resolveRunAuthority({ runId: candidateId })).resolves.toBeDefined()

    // Terminal candidate fails atomically without creating an orphaned empty delegation row.
    const doneId = "execution:agent-turn:d1201-done"
    await createExecutionRun({
      id: doneId,
      kind: "agent-turn",
      sourceId: "d1201-done",
      title: "Finished",
      status: "completed",
      currentRevision: 2,
      startedAt: 100,
      updatedAt: 200,
    })
    await expect(
      promoteRunToDelegation({ candidateRunId: doneId, title: "Should fail" })
    ).rejects.toThrow(/already terminal/)
    expect(await getExecutionRun(`execution:delegation:${doneId}`)).toBeUndefined()
  })

  it("leaves no half-made delegation when its first event cannot be written (H07)", async () => {
    const { promoteRunToDelegation } = await import("./delegation")
    const fail = () => {
      throw new Error("journal write failed")
    }
    const once = async (work: () => Promise<unknown>) => {
      const events = getDb().executionRunEvents
      events.hook("creating", fail)
      try {
        await expect(work()).rejects.toThrow("journal write failed")
      } finally {
        events.hook("creating").unsubscribe(fail)
      }
    }
    const accept = () => acceptDelegation({ delegationId: "h07", title: "Task" })
    await once(accept)
    expect(await getExecutionRun(delegationExecutionRunId("h07"))).toBeUndefined()
    const { runId, created } = await accept()
    expect(created).toBe(true)
    expect((await listExecutionRunEvents(runId)).map((event) => event.type)).toEqual([
      "run.started",
    ])

    const candidateRunId = "execution:agent-turn:h07"
    await createExecutionRun({
      id: candidateRunId,
      kind: "agent-turn",
      sourceId: "h07",
      title: "Long task",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const promote = () => promoteRunToDelegation({ candidateRunId, title: "Task" })
    await once(promote)
    expect((await getExecutionRun(candidateRunId))?.parentRunId).toBeUndefined()
    expect(await getExecutionRun(delegationExecutionRunId(candidateRunId))).toBeUndefined()
    expect(await promote()).toMatchObject({ created: true, adopted: true })
    expect((await getExecutionRun(delegationExecutionRunId(candidateRunId)))?.currentRevision).toBe(
      1
    )
  })
})
