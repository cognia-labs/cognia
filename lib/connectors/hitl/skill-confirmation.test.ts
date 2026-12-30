/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { z } from "zod"
import { buildConfirmSurface } from "@/lib/skills/built-in/_shared/confirm-surface"
import type { BuiltInSkill } from "@/lib/skills/built-in/types"
import {
  activateAccountDatabase,
  captureDatabaseScope,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import { postSkillConfirmation, type SkillConfirmationInput } from "./skill-confirmation"

const mockEnqueue = jest.fn()
jest.mock("../delivery-gateway", () => ({
  enqueueGoverned: (...args: unknown[]) => mockEnqueue(...args),
}))
const mockLiveContext = jest.fn()
jest.mock("./im-elicitation-context", () => ({
  getImElicitationContext: (id: string) => mockLiveContext(id),
}))

const imBinding = {
  adapterId: "lark-1",
  platform: "lark" as const,
  conversationKey: "lark:lark-1:oc_x",
}
const conversationRef = { platform: "lark" as const, adapterId: "lark-1", channelId: "oc_x" }

const skill: BuiltInSkill = {
  id: "lark.calendar.create_event",
  family: "lark.calendar",
  label: { en: "Create event", "zh-CN": "创建日程" },
  description: { en: "Create event", "zh-CN": "创建" },
  platforms: ["lark"],
  mutation: "write",
  imAccess: "always",
  mcpToolName: "lark_calendar_create_event",
  inputSchema: z.object({ calendarId: z.string() }),
  execute: async () => ({ ok: true }),
  hitlSurface: () =>
    buildConfirmSurface({ surfaceId: "sfc_confirm", title: "Confirm", summary: "Create it" }),
}

function input(overrides: Partial<SkillConfirmationInput> = {}): SkillConfirmationInput {
  return {
    ctx: { sessionId: "s_x", imBinding },
    skill,
    args: { calendarId: "cal_1" },
    now: 1_000,
    ...overrides,
  }
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  mockEnqueue.mockReset().mockResolvedValue({ kind: "queued", job: { id: "card" } })
  mockLiveContext.mockReset().mockReturnValue(undefined)
  await restoreDb()
  await getDb().sessions.put({
    id: "s_x",
    title: "Root chat",
    createdAt: 0,
    updatedAt: 0,
    platformBinding: { ...imBinding, conversationRef },
  })
})

describe("postSkillConfirmation", () => {
  it("keeps the preflight target in the host binding, outside the card and skill arguments", async () => {
    const ctx = { ...input().ctx, confirmationTarget: "private-account-task-stamp" }
    expect(await postSkillConfirmation(input({ ctx }))).toMatchObject({ status: "pending_hitl" })
    const [binding] = await getDb().connectorCallbackBindings.toArray()
    expect(binding.payload?.args).toEqual({ calendarId: "cal_1" })
    expect(binding.payload?.executionContext).toMatchObject({
      confirmationTarget: ctx.confirmationTarget,
    })
    expect(JSON.stringify(mockEnqueue.mock.calls)).not.toContain(ctx.confirmationTarget)
  })

  it("T130 refuses a pending schedule approval after the original account was reactivated", async () => {
    const ctx = { ...input().ctx, invocationScope: captureDatabaseScope() }
    activateAccountDatabase("other-confirmation-account")
    clearAccountDatabaseSelection()
    const scheduled = {
      ...skill,
      id: "schedule.run_now",
      family: "schedule",
    } satisfies BuiltInSkill
    await expect(postSkillConfirmation(input({ ctx, skill: scheduled }))).resolves.toMatchObject({
      status: "error",
    })
    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(await getDb().connectorCallbackBindings.count()).toBe(0)
    expect(await getDb().connectorAudit.count()).toBe(0)
  })

  it.each(["before", "after"])(
    "T130 does not report a pending approval after reactivation %s queue commit",
    async (stage) => {
      const ctx = { ...input().ctx, invocationScope: captureDatabaseScope() }
      let signal: AbortSignal | undefined
      mockEnqueue.mockImplementationOnce(async (_message, options) => {
        signal = options.signal
        activateAccountDatabase("moved-while-queueing")
        clearAccountDatabaseSelection()
        if (stage === "before") signal?.throwIfAborted()
        return { id: "committed" }
      })
      const result = await postSkillConfirmation(
        input({ ctx, skill: { ...skill, id: "schedule.run_now", family: "schedule" } })
      )
      expect(mockEnqueue).toHaveBeenCalledTimes(1)
      expect(result.status).toBe("error")
      expect(signal?.aborted).toBe(true)
      expect(await getDb().connectorAudit.count()).toBe(0)
      if (stage === "after") expect(await getDb().connectorCallbackBindings.count()).toBe(2)
    }
  )

  it("T130 expires an unsent approval with its two choices", async () => {
    const result = await postSkillConfirmation(
      input({ skill: { ...skill, id: "schedule.run_now", family: "schedule" } })
    )
    expect(result.status).toBe("pending_hitl")
    const bindings = await getDb().connectorCallbackBindings.toArray()
    expect(bindings).toHaveLength(2)
    const expiresAt = mockEnqueue.mock.calls[0][0].expiresAt
    expect(expiresAt).toBe(1_000 + 7 * 24 * 3600 * 1000)
    expect(bindings.map((b) => b.expiresAt)).toEqual([expiresAt, expiresAt])
  })

  it("posts the skill's surface with confirm and cancel choices that re-fire it", async () => {
    const result = await postSkillConfirmation(input())
    expect(result).toMatchObject({ status: "pending_hitl", surfaceId: "sfc_confirm" })
    const bindings = await getDb().connectorCallbackBindings.toArray()
    expect(bindings.map((b) => [b.componentId, b.allowedActions])).toEqual(
      expect.arrayContaining([
        ["btn_confirm", ["approve"]],
        ["btn_cancel", ["cancel"]],
      ])
    )
    expect(bindings[0]).toMatchObject({
      kind: "skill_invoke",
      conversationKey: imBinding.conversationKey,
      expiresAt: 1_000 + 7 * 24 * 3600 * 1000,
      payload: { skillId: skill.id, args: { calendarId: "cal_1" }, sessionId: "s_x" },
      // No running inbound job and no live turn: only operators may answer.
      actorScope: { mode: "operators" },
    })
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: "lark-1",
        source: "skill",
        authorization: { kind: "system-notice", inboundConversationKey: imBinding.conversationKey },
        request: expect.objectContaining({ conversationRef }),
      }),
      {
        signal: expect.objectContaining({ aborted: false }),
        executionContext: { sessionId: "s_x", executionRunId: undefined },
      }
    )
    expect(
      await getDb().connectorAudit.where("kind").equals("builtin_skill_hitl_pending").count()
    ).toBe(1)
  })

  it("lets only the live turn's initiator answer, through its delivery target", async () => {
    const deliveryTarget = { conversationRef: { ...conversationRef, threadId: "t_1" } }
    mockLiveContext.mockReturnValue({
      sessionId: "s_x",
      ...imBinding,
      conversationRef,
      deliveryTarget,
      initiatorUserId: "ou_1",
    })
    await postSkillConfirmation(input())
    const [binding] = await getDb().connectorCallbackBindings.toArray()
    expect(binding.actorScope).toEqual({ mode: "initiator", allowedUserIds: ["ou_1"] })
    expect(mockEnqueue.mock.calls[0][0].request).toMatchObject({
      conversationRef: deliveryTarget.conversationRef,
      deliveryTarget,
    })
  })

  it("refuses a binding that is not the session's conversation", async () => {
    const result = await postSkillConfirmation(
      input({
        ctx: { sessionId: "s_x", imBinding: { ...imBinding, conversationKey: "lark:lark-1:oc_y" } },
      })
    )
    expect(result).toEqual({
      status: "error",
      message: "No active delivery target for this confirmation",
    })
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it("refuses while the live turn is drafting", async () => {
    mockLiveContext.mockReturnValue({
      sessionId: "s_x",
      ...imBinding,
      conversationRef,
      drafting: true,
    })
    expect(await postSkillConfirmation(input())).toMatchObject({ status: "error" })
    expect(await getDb().connectorCallbackBindings.count()).toBe(0)
  })

  it("removes both choices when the card cannot be queued", async () => {
    mockEnqueue.mockRejectedValueOnce(new Error("queue unavailable"))
    expect(await postSkillConfirmation(input())).toEqual({
      status: "error",
      message: "queue unavailable",
    })
    expect(await getDb().connectorCallbackBindings.count()).toBe(0)
  })

  it("refuses a skill without a confirmation surface", async () => {
    const { hitlSurface: _unused, ...bare } = skill
    expect(await postSkillConfirmation(input({ skill: bare }))).toEqual({
      status: "error",
      message: `Skill "${skill.id}" requires HITL but defines no hitlSurface.`,
    })
  })
})
