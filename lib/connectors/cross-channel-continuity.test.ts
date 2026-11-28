/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import type { ChatSession } from "@cognia/agent-config-types"
import type { NormalizedInboundEvent } from "@/types/connectors/event"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createExecutionRun, putExecutionRunBinding } from "@/lib/db/execution-runs"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import {
  __resetConnectorGoalDriversForTesting,
  startConnectorGoalDriver,
} from "@/lib/connectors/commands/goal"
import { migrateSessionContinuityToPrivateDm } from "./cross-channel-continuity"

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
})
