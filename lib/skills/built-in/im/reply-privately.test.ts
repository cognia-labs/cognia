jest.mock("@/lib/connectors/session-bindings", () => ({ findSessionByConversationKey: jest.fn() }))
jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: jest.fn(),
}))
jest.mock("@/lib/connectors/lifecycle", () => ({ getRunningAdapter: jest.fn() }))
const mockInboundJobFirst = jest.fn(async () => undefined)
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    connectorInboundJobs: {
      where: () => ({
        equals: () => ({
          filter: () => ({
            first: mockInboundJobFirst,
          }),
        }),
      }),
    },
  }),
}))
jest.mock("@/lib/connectors/delivery-gateway", () => ({
  enqueueAuthorized: jest.fn(async () => ({ kind: "queued" })),
}))

import "./reply-privately"
import { getSharedBuiltInSkillRegistry } from "../registry"
import { getRunningAdapter } from "@/lib/connectors/lifecycle"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import { findSessionByConversationKey } from "@/lib/connectors/session-bindings"
import { enqueueAuthorized } from "@/lib/connectors/delivery-gateway"

beforeEach(() => jest.clearAllMocks())

describe("im.reply_privately", () => {
  it("delegates group-to-private target resolution to the running adapter and enqueues via delivery-gateway (QQ-03)", async () => {
    const groupTarget = {
      address: {
        conversationKey: "qq-official:qq-1:G1",
        platform: "qq-official",
        adapterId: "qq-1",
        scopeKind: "group",
        containerId: "G1",
      },
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq-1",
        scene: "group",
        sceneId: "G1",
        msgId: "group-msg-1",
        authorMemberOpenId: "U-sender",
        receivedAt: Date.now(),
      },
      sourceMessageId: "group-msg-1",
      refreshedAt: Date.now(),
    }
    const privateRef = {
      platform: "qq-official",
      adapterId: "qq-1",
      scene: "c2c",
      sceneId: "U-sender",
      msgId: "group-msg-1",
      receivedAt: groupTarget.refreshedAt,
      originScene: "group",
      originGroupOpenId: "G1",
      originMemberOpenId: "U-sender",
    }
    const privateTarget = {
      address: {
        conversationKey: "qq-official:qq-1:U-sender",
        platform: "qq-official",
        adapterId: "qq-1",
        scopeKind: "private",
        containerId: "U-sender",
      },
      conversationRef: privateRef,
      sourceMessageId: "group-msg-1",
      refreshedAt: groupTarget.refreshedAt,
    }
    const buildGroupPrivateReplyTarget = jest.fn(async () => ({
      conversationKey: "qq-official:qq-1:U-sender",
      conversationRef: privateRef,
      deliveryTarget: privateTarget,
      recipientUserId: "U-sender",
    }))
    jest.mocked(getRunningAdapter).mockReturnValue({
      adapter: {
        id: "qq-1",
        health: () => ({ state: "running" }),
        buildGroupPrivateReplyTarget,
      },
    } as never)
    jest
      .mocked(getConnectorConversationState)
      .mockResolvedValue({ deliveryTarget: groupTarget } as never)

    const skill = getSharedBuiltInSkillRegistry().get("im.reply_privately")!
    expect(skill).toMatchObject({ mutation: "write", imAccess: "opt-in" })

    const res = await skill.execute(
      { groupConversationKey: "qq-official:qq-1:G1", message: "Private follow-up" },
      {
        sessionId: "s-1",
        executionRunId: "run-1",
        outboundAuthorization: { kind: "human", actor: "connector-user" },
      }
    )

    expect(buildGroupPrivateReplyTarget).toHaveBeenCalledWith({
      groupConversationKey: "qq-official:qq-1:G1",
      groupConversationRef: groupTarget.conversationRef,
    })
    expect(enqueueAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: "qq-1",
        conversationKey: "qq-official:qq-1:U-sender",
        source: "skill",
        authorization: { kind: "human", actor: "connector-user" },
        request: expect.objectContaining({
          conversationRef: privateRef,
          deliveryTarget: privateTarget,
          segments: [{ type: "text", text: "Private follow-up" }],
        }),
      }),
      { signal: undefined, executionContext: { sessionId: "s-1", executionRunId: "run-1" } }
    )
    expect(res).toEqual({
      status: "queued",
      conversationKey: "qq-official:qq-1:U-sender",
      recipientUserId: "U-sender",
    })
  })

  it("refuses private-source chats and missing captured destinations in preflight", async () => {
    jest.mocked(getRunningAdapter).mockReturnValue({
      adapter: { id: "qq-1", health: () => ({ state: "running" }) },
    } as never)
    jest.mocked(getConnectorConversationState).mockResolvedValue({
      deliveryTarget: {
        address: {
          conversationKey: "qq-official:qq-1:U1",
          scopeKind: "private",
        },
      },
    } as never)
    const skill = getSharedBuiltInSkillRegistry().get("im.reply_privately")!
    await expect(
      skill.preflight!(
        { groupConversationKey: "qq-official:qq-1:U1", message: "hi" },
        { sessionId: "s" }
      )
    ).rejects.toThrow(/group or channel/)
    expect(enqueueAuthorized).not.toHaveBeenCalled()
  })

  it("rejects messages containing leaking PII before enqueueing", async () => {
    const skill = getSharedBuiltInSkillRegistry().get("im.reply_privately")!
    const res = await skill.execute(
      {
        groupConversationKey: "qq-official:qq-1:G1",
        message: "Here is my OpenAI key sk-1234567890abcdefghijklmnop1234567890",
      },
      { sessionId: "s-1", executionRunId: "run-1" }
    )
    expect(res).toMatchObject({ status: "denied", reason: "pii_blocked" })
    expect(enqueueAuthorized).not.toHaveBeenCalled()
  })

  it("falls back to an existing captured private conversation on platforms without cross-scene passive replies", async () => {
    const groupTarget = {
      address: {
        conversationKey: "lark:l1:oc_group",
        platform: "lark",
        adapterId: "l1",
        scopeKind: "group",
        containerId: "oc_group",
      },
      conversationRef: { platform: "lark", adapterId: "l1", chatId: "oc_group" },
      refreshedAt: Date.now(),
    }
    const directTarget = {
      address: {
        conversationKey: "lark:l1:ou_alice",
        platform: "lark",
        adapterId: "l1",
        scopeKind: "private",
        containerId: "ou_alice",
      },
      conversationRef: { platform: "lark", adapterId: "l1", chatId: "oc_dm_alice" },
      refreshedAt: Date.now(),
    }
    jest.mocked(getRunningAdapter).mockReturnValue({
      adapter: { id: "l1", health: () => ({ state: "running" }) },
    } as never)
    jest.mocked(getConnectorConversationState).mockImplementation(async (key: string) => {
      if (key === "lark:l1:oc_group") return { deliveryTarget: groupTarget } as never
      if (key === "lark:l1:ou_alice") return { deliveryTarget: directTarget } as never
      return undefined
    })
    jest.mocked(findSessionByConversationKey).mockResolvedValue(undefined)

    const skill = getSharedBuiltInSkillRegistry().get("im.reply_privately")!
    const res = await skill.execute(
      {
        groupConversationKey: "lark:l1:oc_group",
        recipientUserId: "ou_alice",
        message: "Direct follow-up",
      },
      { sessionId: "s-1", executionRunId: "run-1" }
    )
    expect(res).toEqual({
      status: "queued",
      conversationKey: "lark:l1:ou_alice",
      recipientUserId: "ou_alice",
    })
  })

  it("fails closed when an explicit sourceMessageId is not found instead of targeting the latest sender (QQ-03)", async () => {
    const latestGroupTarget = {
      address: {
        conversationKey: "qq-official:qq-1:GO_1",
        platform: "qq-official",
        adapterId: "qq-1",
        scopeKind: "group",
        containerId: "GO_1",
      },
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq-1",
        scene: "group",
        sceneId: "GO_1",
        msgId: "msg-bob-latest",
        authorMemberOpenId: "U_bob",
        receivedAt: Date.now(),
      },
      sourceMessageId: "msg-bob-latest",
      refreshedAt: Date.now(),
    }
    jest.mocked(getRunningAdapter).mockReturnValue({
      adapter: {
        id: "qq-1",
        health: () => ({ state: "running" }),
        buildGroupPrivateReplyTarget: jest.fn(),
      },
    } as never)
    jest.mocked(getConnectorConversationState).mockResolvedValue({
      deliveryTarget: latestGroupTarget,
    } as never)
    jest.mocked(findSessionByConversationKey).mockResolvedValue(undefined)

    const skill = getSharedBuiltInSkillRegistry().get("im.reply_privately")!
    await expect(
      skill.preflight!(
        {
          groupConversationKey: "qq-official:qq-1:GO_1",
          sourceMessageId: "msg-alice-missing",
          message: "Secret for Alice only",
        },
        { sessionId: "s-1", executionRunId: "run-1" }
      )
    ).rejects.toThrow(/msg-alice-missing.*not found/i)
  })
})
