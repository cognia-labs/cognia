/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import type { ChatSession } from "@cognia/agent-config-types"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createExecutionRun, putExecutionRunBinding } from "@/lib/db/execution-runs"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import {
  __resetConnectorGoalDriversForTesting,
  startConnectorGoalDriver,
} from "@/lib/connectors/commands/goal"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import {
  hasUnmovedContinuity,
  migrateSessionContinuityToPrivateDm,
} from "./cross-channel-continuity"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  __resetConnectorGoalDriversForTesting()
})
afterAll(dbFixture.dispose)

const NEW_DM_KEY = "telegram:tg-dm:owner-dm"
const OLD_CHAT_KEY = "lark:lark-1:oc-origin"

function makePrivateDmEvent(): NormalizedInboundEvent {
  return {
    platform: "telegram",
    adapterId: "tg-dm",
    conversationKey: NEW_DM_KEY,
    conversationRef: { platform: "telegram", adapterId: "tg-dm", chatId: "owner-dm" },
    conversationAddress: {
      conversationKey: NEW_DM_KEY,
      platform: "telegram",
      adapterId: "tg-dm",
      scopeKind: "private",
      containerId: "owner-dm",
    },
    kind: "message",
    messageId: "msg-resume-1",
    timestamp: 10_000,
    sender: { id: "pi-owner", remoteUserId: "tg-owner-1", displayName: "Owner" },
    channel: { kind: "private", id: "owner-dm", name: "Owner" },
    plainText: "/resume #1",
    segments: [{ type: "text", text: "/resume #1" }],
    raw: {},
  } as unknown as NormalizedInboundEvent
}

function makeReboundSession(id: string): ChatSession {
  return {
    id,
    title: "Q4 Launch Plan",
    kind: "direct",
    platformBinding: {
      platform: "telegram",
      adapterId: "tg-dm",
      conversationKey: NEW_DM_KEY,
      conversationRef: { platform: "telegram", adapterId: "tg-dm", chatId: "owner-dm" },
      scopeKind: "private",
    },
    platformConversationKey: NEW_DM_KEY,
    createdAt: 100,
    updatedAt: 10_000,
  }
}

/** A question a live run waits on, as its engine records it. */
async function putInterrupt(
  row: Pick<ExecutionRunInterrupt, "id" | "runId" | "type" | "requestDigest"> &
    Partial<ExecutionRunInterrupt>
): Promise<void> {
  await getDb().executionRunInterrupts.put({
    status: "pending",
    title: row.id,
    createdAt: 250,
    ...row,
  } as ExecutionRunInterrupt)
}

describe("migrateSessionContinuityToPrivateDm (F8)", () => {
  it("migrates active Goal/Team run bindings to the private DM, disables old channel bindings, and re-surfaces pending approvals", async () => {
    const db = getDb()
    const session = makeReboundSession("sess-q4")
    await db.sessions.put(session)

    // 1. Active Desktop-started Goal without an IM binding yet
    await db.chatGoals.put({
      id: "goal-q4",
      sessionId: session.id,
      safeObjective: "Ship Q4 release",
      rawObjective: "Ship Q4 release",
      status: "active",
      generationId: 1,
      createdAt: 100,
      updatedAt: 200,
      subgoals: [],
    } as never)

    // 2. Active Team execution run previously bound to Lark
    const teamExecRunId = "execution:team:team-run-1"
    await createExecutionRun({
      id: teamExecRunId,
      kind: "team",
      sourceId: "team-run-1",
      sessionId: session.id,
      title: "Launch Squad",
      status: "waiting",
      currentRevision: 4,
      startedAt: 100,
      updatedAt: 300,
    })
    await putExecutionRunBinding({
      id: `execution-binding:${teamExecRunId}:lark-1:${OLD_CHAT_KEY}`,
      runId: teamExecRunId,
      adapterId: "lark-1",
      conversationKey: OLD_CHAT_KEY,
      status: "active",
      deliveryMode: "native",
      lastProjectedRevision: 4,
      createdAt: 100,
      updatedAt: 300,
    })

    // 3. Pending plan_approve callbacks sitting on the old Lark channel
    await putInterrupt({
      id: "plan-interrupt:team-run-1:1",
      runId: teamExecRunId,
      type: "plan_approval",
      requestDigest: "plan-approval:team-run-1:1",
    })
    await recordCallbackBinding({
      adapterId: "lark-1",
      actionId: "plan_approve:old123",
      surfaceId: `plan_approve:${OLD_CHAT_KEY}:old123`,
      componentId: "approve",
      conversationKey: OLD_CHAT_KEY,
      kind: "plan_approve",
      payload: {
        runId: "team-run-1",
        teamId: "squad-1",
        requestId: "plan-approval:team-run-1:1",
        decision: "approve",
      },
      actorScope: { mode: "initiator", allowedUserIds: ["lark-user-1"] },
      allowedActions: ["approve"],
      expiresAt: 100_000,
    })
    await recordCallbackBinding({
      adapterId: "lark-1",
      actionId: "plan_reject:old123",
      surfaceId: `plan_approve:${OLD_CHAT_KEY}:old123`,
      componentId: "reject",
      conversationKey: OLD_CHAT_KEY,
      kind: "plan_approve",
      payload: {
        runId: "team-run-1",
        teamId: "squad-1",
        requestId: "plan-approval:team-run-1:1",
        decision: "reject",
      },
      actorScope: { mode: "initiator", allowedUserIds: ["lark-user-1"] },
      allowedActions: ["cancel"],
      expiresAt: 100_000,
    })

    // 4. Desktop-originated pending tool interrupt on the Goal run
    await db.executionRunInterrupts.put({
      id: "tool-interrupt:execution:goal:goal-q4:req-tool-1",
      runId: "execution:goal:goal-q4",
      type: "tool_approval",
      status: "pending",
      title: "Approve send_email",
      toolName: "send_email",
      requestDigest: "req-tool-1",
      expiresAt: 100_000,
      createdAt: 250,
    } as never)

    // 5. Active connector goal driver originally targeting OLD_CHAT_KEY
    let triggerTurn!: () => Promise<void>
    const goalEnqueue = jest.fn(async () => ({ id: "job-goal" }))
    startConnectorGoalDriver(
      {
        adapterId: "lark-1",
        conversationKey: OLD_CHAT_KEY,
        conversationRef: { platform: "lark", adapterId: "lark-1" },
        sessionId: session.id,
        goalId: "goal-q4",
        appSettings: null,
      },
      {
        enqueue: goalEnqueue as never,
        run: (async (opts: { onTurn: (t: string, i: number, g: unknown) => Promise<void> }) => {
          await new Promise<void>((resolve) => {
            triggerTurn = async () => {
              await opts.onTurn("Goal progress after resume", 1, {})
              resolve()
            }
          })
          return { status: "completed", turns: 1 }
        }) as never,
      }
    )

    const enqueuedCards: Array<Record<string, unknown>> = []
    const result = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
      now: () => 10_000,
      enqueue: jest.fn(async (input) => {
        enqueuedCards.push(input as unknown as Record<string, unknown>)
        return { id: `card-${enqueuedCards.length}` } as never
      }),
    })

    expect(result.migratedRunIds).toEqual(
      expect.arrayContaining(["execution:goal:goal-q4", teamExecRunId])
    )
    expect(result.retargetedGoalDriverCount).toBe(1)
    expect(result.migratedApprovalCount).toBe(2)

    // Old Team binding disabled, new DM bindings active with lastProjectedRevision = 0
    const oldBinding = await db.executionRunBindings.get(
      `execution-binding:${teamExecRunId}:lark-1:${OLD_CHAT_KEY}`
    )
    expect(oldBinding?.status).toBe("disabled")

    const newTeamBinding = await db.executionRunBindings.get(
      `execution-binding:${teamExecRunId}:tg-dm:${NEW_DM_KEY}`
    )
    expect(newTeamBinding).toMatchObject({
      status: "active",
      adapterId: "tg-dm",
      conversationKey: NEW_DM_KEY,
      lastProjectedRevision: 0,
      recipientUserId: "tg-owner-1",
    })

    const newGoalBinding = await db.executionRunBindings.get(
      `execution-binding:execution:goal:goal-q4:tg-dm:${NEW_DM_KEY}`
    )
    expect(newGoalBinding).toMatchObject({
      status: "active",
      conversationKey: NEW_DM_KEY,
      lastProjectedRevision: 0,
    })

    // Pending plan_approve and tool_approve cards were enqueued to the new DM with new bindings
    expect(enqueuedCards).toHaveLength(2)
    expect(enqueuedCards.every((c) => c.conversationKey === NEW_DM_KEY)).toBe(true)

    const dmCallbacks = await db.connectorCallbackBindings
      .filter((row) => row.conversationKey === NEW_DM_KEY)
      .toArray()
    expect(dmCallbacks.filter((r) => r.kind === "plan_approve")).toHaveLength(2)
    expect(dmCallbacks.filter((r) => r.kind === "tool_approve")).toHaveLength(2)
    expect(
      dmCallbacks.every(
        (r) =>
          r.actorScope?.mode === "initiator" && r.actorScope.allowedUserIds?.includes("tg-owner-1")
      )
    ).toBe(true)

    // Subsequent turns of the live Goal driver now post to NEW_DM_KEY!
    await triggerTurn()
    await new Promise((r) => setTimeout(r, 0))
    expect(goalEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: "tg-dm",
        conversationKey: NEW_DM_KEY,
      })
    )
  })

  it("keeps the run controllable, without a card, in a DM that turned its card off", async () => {
    const session = makeReboundSession("sess-quiet-dm")
    await getDb().sessions.put(session)
    await createExecutionRun({
      id: "execution:team:quiet",
      kind: "team",
      sourceId: "quiet",
      sessionId: session.id,
      title: "Squad",
      status: "running",
      currentRevision: 1,
      startedAt: 1,
      updatedAt: 1,
    })
    await getDb().conversationOverrides.put({
      id: "o-quiet",
      conversationKey: NEW_DM_KEY,
      sessionId: session.id,
      liveActivity: false,
      createdAt: 1,
      updatedAt: 1,
    })
    await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
      now: () => 10_000,
      enqueue: jest.fn(async () => ({ id: "card" }) as never),
    })
    expect(
      await getDb()
        .executionRunBindings.where("runId")
        .equals("execution:team:quiet")
        .filter((row) => row.status === "active")
        .toArray()
    ).toMatchObject([{ conversationKey: NEW_DM_KEY, deliveryMode: "none" }])
  })

  it("A13: preserves tool outbound recipients and live plan preview/revision/riskReason on cross-channel re-emission", async () => {
    const db = getDb()
    const { rememberRunApprovalOutbound, forgetRunApprovalOutbound } =
      await import("@/lib/execution/run-approval-outbound")
    const { makeImPlanApprovalDelegate } = await import("@/lib/connectors/hitl/plan-approval")
    const { resolveApproval } = await import("@/lib/ai/agent/execution/hitl/approval-registry")

    const sessionId = "sess-a13"
    const runId = "execution:agent-turn:a13-tool"
    const teamRunId = "run_team_a13"
    const teamExecId = "execution:team:run_team_a13"
    const interruptId = "tool-int-a13"
    const now = Date.now()

    await db.sessions.put({
      id: sessionId,
      title: "A13 Session",
      kind: "direct",
      createdAt: now,
      updatedAt: now,
    } as never)
    await db.executionRuns.put({
      id: runId,
      kind: "agent-turn",
      sourceId: runId,
      sessionId,
      title: "Send report",
      status: "waiting",
      currentRevision: 1,
      startedAt: now,
      updatedAt: now,
    } as never)
    await db.executionRuns.put({
      id: teamExecId,
      kind: "team",
      sourceId: teamRunId,
      sessionId,
      title: "Deploy Squad",
      status: "waiting",
      currentRevision: 1,
      startedAt: now,
      updatedAt: now,
    } as never)

    await putInterrupt({
      id: interruptId,
      runId,
      type: "tool_approval",
      requestDigest: "req-a13",
      expiresAt: now + 60_000,
    })
    rememberRunApprovalOutbound(interruptId, {
      enforced: true,
      targets: [{ kind: "conversation", channel: "lark", recipient: "conv:lark:lark-1:oc_ops" }],
    } as never)
    await db.connectorCallbackBindings.bulkPut([
      {
        id: "lark-1:tool_approve:a13",
        adapterId: "lark-1",
        actionId: "tool_approve:a13",
        surfaceId: "tool_approve:old:a13",
        componentId: "allow",
        conversationKey: OLD_CHAT_KEY,
        kind: "tool_approve",
        payload: {
          sessionId,
          requestId: "req-a13",
          toolName: "im_send",
          decision: "allow",
          interruptId,
          runId,
        },
        createdAt: now,
        expiresAt: now + 60_000,
      },
      {
        id: "lark-1:tool_allow_request:a13",
        adapterId: "lark-1",
        actionId: "tool_allow_request:a13",
        surfaceId: "tool_approve:old:a13",
        componentId: "allowRequest",
        conversationKey: OLD_CHAT_KEY,
        kind: "tool_approve",
        payload: {
          sessionId,
          requestId: "req-a13",
          toolName: "im_send",
          decision: "allow_request",
          interruptId,
          runId,
        },
        createdAt: now,
        expiresAt: now + 60_000,
      },
    ])

    const planPromise = makeImPlanApprovalDelegate({
      runId: teamRunId,
      teamId: "team-a13",
      objective: "Migrate DB safely",
      adapterId: "lark-1",
      conversationKey: OLD_CHAT_KEY,
      conversationRef: { platform: "lark", adapterId: "lark-1", channelId: "old" },
      enqueue: jest.fn(async () => ({ id: "job-old-plan" }) as never),
      audit: jest.fn(async () => undefined) as never,
    })({
      planText: "Step 1: Backup DB\nStep 2: Apply migration",
      revision: 3,
      riskReason: "Schema DDL touches production table",
    })
    await new Promise((r) => setTimeout(r, 0))

    const enqueued: Array<{ request: { segments: Array<{ content?: unknown }> } }> = []
    try {
      await migrateSessionContinuityToPrivateDm(
        {
          platform: "telegram",
          adapterId: "tg-dm",
          selfId: "bot",
          messageId: "m-a13",
          conversationKey: NEW_DM_KEY,
          conversationRef: { platform: "telegram", adapterId: "tg-dm", chatId: "owner-dm" },
          channel: { kind: "private", id: "dm" },
          sender: {
            id: "tg:owner",
            platform: "telegram",
            adapterId: "tg-dm",
            remoteUserId: "tg-owner-1",
          },
          plainText: "/resume",
          segments: [{ type: "text", text: "/resume" }],
          timestamp: now,
        } as unknown as NormalizedInboundEvent,
        (await db.sessions.get(sessionId))!,
        {
          enqueue: jest.fn(async (input) => {
            enqueued.push(input as never)
            return { id: "migrated-job" } as never
          }),
        }
      )
      const serialized = JSON.stringify(enqueued)
      expect(serialized).toContain("oc_ops")
      expect(serialized).toContain("allowRequest")
      expect(serialized).toContain("Step 1: Backup DB")
      expect(serialized).toContain("Schema DDL touches production table")
      const migratedPlanBinding = (await db.connectorCallbackBindings.toArray()).find(
        (row) => row.kind === "plan_approve" && row.conversationKey === NEW_DM_KEY
      )
      expect(migratedPlanBinding?.payload).toMatchObject({ revision: 3 })
    } finally {
      forgetRunApprovalOutbound(interruptId)
      resolveApproval(teamRunId, `plan-approval:${teamRunId}:3`, { decision: "deny" })
      await planPromise
    }
  })

  it("D12-06: counts failed approval re-emission and rolls back new DM bindings so retry is not skipped", async () => {
    const db = getDb()
    const session = makeReboundSession("sess-d1206")
    await db.sessions.put(session)
    await createExecutionRun({
      id: "execution:agent-turn:d1206",
      kind: "agent-turn",
      sourceId: "d1206",
      sessionId: session.id,
      title: "D12-06 run",
      status: "waiting",
      currentRevision: 1,
      startedAt: 100,
      updatedAt: 200,
    })
    await putInterrupt({
      id: "tool-interrupt:d1206",
      runId: "execution:agent-turn:d1206",
      type: "tool_approval",
      requestDigest: "req-d1206",
    })
    await recordCallbackBinding({
      adapterId: "lark-1",
      actionId: "tapa:oldd1206",
      surfaceId: "tool_approve:old:d1206",
      componentId: "allow",
      conversationKey: OLD_CHAT_KEY,
      kind: "tool_approve",
      payload: {
        sessionId: session.id,
        requestId: "req-d1206",
        toolName: "bash",
        decision: "allow",
      },
      expiresAt: 100_000,
    })

    const failingEnqueue = jest.fn(async () => {
      throw new Error("queue unavailable")
    })
    const first = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
      enqueue: failingEnqueue as never,
      now: () => 10_000,
    })
    expect(first.migratedApprovalCount).toBe(0)
    expect(first.failedApprovalCount).toBe(1)
    // Newly written DM callback bindings were rolled back so a retry will try again.
    const dmBindingsAfterFail = (await db.connectorCallbackBindings.toArray()).filter(
      (row) => row.conversationKey === NEW_DM_KEY
    )
    expect(dmBindingsAfterFail).toHaveLength(0)

    const succeedingEnqueue = jest.fn(async () => ({ id: "ok-job" }) as never)
    const second = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
      enqueue: succeedingEnqueue,
      now: () => 11_000,
    })
    expect(second.migratedApprovalCount).toBe(1)
    expect(second.failedApprovalCount).toBe(0)
    expect(succeedingEnqueue).toHaveBeenCalledTimes(1)
  })

  describe("a tool question shown in the old chat", () => {
    const RUN = "execution:agent-turn:ask"
    const session = makeReboundSession("sess-ask")
    const buttonsHere = async () =>
      (await getDb().connectorCallbackBindings.toArray()).filter(
        (row) => row.conversationKey === NEW_DM_KEY
      )

    beforeEach(async () => {
      await getDb().sessions.put(session)
      await createExecutionRun({
        id: RUN,
        kind: "agent-turn",
        sourceId: "ask",
        sessionId: session.id,
        title: "Ask",
        status: "waiting",
        currentRevision: 1,
        startedAt: 100,
        updatedAt: 200,
      })
      await putInterrupt({
        id: "tool-interrupt:ask",
        runId: RUN,
        type: "tool_approval",
        requestDigest: "req-ask",
        expiresAt: 90_000,
      })
      for (const [decision, componentId] of [
        ["allow", "allow"],
        ["deny", "deny"],
      ]) {
        await recordCallbackBinding({
          adapterId: "lark-1",
          actionId: `old-${decision}`,
          surfaceId: "tool_approve:old:ask",
          componentId,
          conversationKey: OLD_CHAT_KEY,
          kind: "tool_approve",
          payload: {
            sessionId: session.id,
            requestId: "req-ask",
            toolName: "bash",
            decision,
            interruptId: "tool-interrupt:ask",
            runId: RUN,
          },
          expiresAt: 90_000,
        })
      }
    })

    /** Queue the card for real, so a later move can find it. */
    const queue = () =>
      jest.fn(
        async (input: {
          request: { metadata: { idempotencyKey: string } }
          expiresAt?: number
        }) => {
          const { idempotencyKey } = input.request.metadata
          await getDb().outboundQueue.put({
            id: idempotencyKey,
            idempotencyKey,
            conversationKey: NEW_DM_KEY,
            status: "pending",
          } as never)
          return { id: idempotencyKey } as never
        }
      )

    it("moves it with every button, still expiring when the question does", async () => {
      const enqueue = queue()
      const result = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
        now: () => 10_000,
        enqueue: enqueue as never,
      })
      expect(result).toMatchObject({ migratedApprovalCount: 1, failedApprovalCount: 0 })
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: 90_000 }))
      expect((await buttonsHere()).map((row) => [row.componentId, row.expiresAt]).sort()).toEqual([
        ["allow", 90_000],
        ["deny", 90_000],
      ])
      expect(await hasUnmovedContinuity(makePrivateDmEvent(), session, 10_000)).toBe(false)
    })

    it("sends no second card when the move runs again", async () => {
      const enqueue = queue()
      const deps = { now: () => 10_000, enqueue: enqueue as never }
      await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, deps)
      const again = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, deps)
      expect(again).toMatchObject({ migratedApprovalCount: 0, failedApprovalCount: 0 })
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(await buttonsHere()).toHaveLength(2)
    })

    it("keeps no half card when one button cannot be stored", async () => {
      let recorded = 0
      const enqueue = queue()
      const result = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
        now: () => 10_000,
        enqueue: enqueue as never,
        recordBinding: async (input) => {
          recorded += 1
          if (recorded === 2) throw new Error("storage full")
          return recordCallbackBinding(input)
        },
      })
      expect(result).toMatchObject({ migratedApprovalCount: 0, failedApprovalCount: 1 })
      expect(await buttonsHere()).toHaveLength(0)
      expect(enqueue).not.toHaveBeenCalled()
      expect(await hasUnmovedContinuity(makePrivateDmEvent(), session, 10_000)).toBe(true)
    })

    it("sends the card once more when the app closed between its buttons and the card", async () => {
      const closed = new Promise<never>(() => undefined)
      void migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
        now: () => 10_000,
        enqueue: (() => closed) as never,
      })
      for (let i = 0; i < 100 && (await buttonsHere()).length < 2; i++)
        await new Promise((r) => setTimeout(r, 5))
      const [orphan] = await buttonsHere()
      expect(await hasUnmovedContinuity(makePrivateDmEvent(), session, 10_000)).toBe(true)

      const enqueue = queue()
      const result = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
        now: () => 11_000,
        enqueue: enqueue as never,
      })
      expect(result.migratedApprovalCount).toBe(1)
      expect(enqueue).toHaveBeenCalledTimes(1)
      const buttons = await buttonsHere()
      expect(buttons).toHaveLength(2)
      expect(buttons.map((row) => row.surfaceId)).not.toContain(orphan.surfaceId)
    })

    it.each<[string, Partial<ExecutionRunInterrupt>]>([
      ["answered", { status: "approved" }],
      ["expired", { expiresAt: 5_000 }],
    ])("leaves a question alone that was %s meanwhile", async (_name, change) => {
      await getDb().executionRunInterrupts.update("tool-interrupt:ask", change)
      const enqueue = queue()
      const result = await migrateSessionContinuityToPrivateDm(makePrivateDmEvent(), session, {
        now: () => 10_000,
        enqueue: enqueue as never,
      })
      expect(result).toMatchObject({ migratedApprovalCount: 0, failedApprovalCount: 0 })
      expect(enqueue).not.toHaveBeenCalled()
      expect(await buttonsHere()).toHaveLength(0)
    })
  })
})
