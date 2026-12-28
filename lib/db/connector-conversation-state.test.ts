import { createDbTestFixture } from "./test-fixture"
import { getDb } from "./schema"
import {
  activateConnectorConversation,
  closeConnectorConversation,
  getConnectorConversationState,
  refreshConnectorConversationDeliveryTarget,
  stampConnectorConversationPrincipal,
  touchConnectorConversation,
} from "./connector-conversation-state"
import type { ConversationDeliveryTarget } from "@cognia/plugin-contract/types/connectors/event"

const TARGET: ConversationDeliveryTarget = {
  address: {
    conversationKey: "lark:lk-1:oc-1:omt-1",
    platform: "lark",
    adapterId: "lk-1",
    scopeKind: "thread",
    containerId: "oc-1",
    topicId: "omt-1",
  },
  conversationRef: {
    platform: "lark",
    adapterId: "lk-1",
    channelId: "oc-1",
    threadTs: "omt-1",
    threadRootMessageId: "om-1",
  },
  sourceMessageId: "om-1",
  refreshedAt: 1_000,
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("connector conversation state", () => {
  it("preserves provider delivery consent through target refresh and activation", async () => {
    const state = await refreshConnectorConversationDeliveryTarget(TARGET, { now: 1000 })
    await getDb().connectorConversationStates.put({
      ...state,
      deliveryPermissions: { proactive: false, updatedAt: 1000 },
    })
    await refreshConnectorConversationDeliveryTarget(
      { ...TARGET, refreshedAt: 2000 },
      { now: 2000 }
    )
    await activateConnectorConversation(TARGET, {
      activatedBy: "user",
      now: 3000,
      expiresAt: 10000,
    })
    expect(
      (await getConnectorConversationState(TARGET.address.conversationKey))?.deliveryPermissions
    ).toEqual({ proactive: false, updatedAt: 1000 })
  })
  it("persists activation, refreshes the latest target, and closes explicitly", async () => {
    await activateConnectorConversation(TARGET, {
      activatedBy: "ou-1",
      expiresAt: 86_401_000,
      now: 1_000,
    })

    expect(await getConnectorConversationState(TARGET.address.conversationKey)).toEqual(
      expect.objectContaining({
        conversationKey: TARGET.address.conversationKey,
        adapterId: "lk-1",
        activationStatus: "active",
        activatedBy: "ou-1",
        expiresAt: 86_401_000,
        deliveryTarget: TARGET,
      })
    )

    const refreshed: ConversationDeliveryTarget = {
      ...TARGET,
      sourceMessageId: "om-2",
      refreshedAt: 2_000,
      conversationRef: { ...TARGET.conversationRef, threadRootMessageId: "om-2" },
    }
    await touchConnectorConversation(TARGET.address.conversationKey, {
      deliveryTarget: refreshed,
      expiresAt: 86_402_000,
      now: 2_000,
    })
    expect(
      (await getConnectorConversationState(TARGET.address.conversationKey))?.deliveryTarget
    ).toEqual(refreshed)

    await closeConnectorConversation(TARGET.address.conversationKey, { now: 3_000 })
    const closed = await getConnectorConversationState(TARGET.address.conversationKey)
    expect(closed).toEqual(expect.objectContaining({ activationStatus: "inactive" }))
    expect(closed?.expiresAt).toBeUndefined()
  })

  it("never lets late history undo what a later message set (C05)", async () => {
    const key = TARGET.address.conversationKey
    const at = (timestamp: number, sourceMessageId: string): ConversationDeliveryTarget => ({
      ...TARGET,
      sourceMessageId,
      refreshedAt: timestamp,
    })
    await activateConnectorConversation(at(80_000, "live"), {
      activatedBy: "ou-1",
      expiresAt: 170_000,
      sourceTimestamp: 80_000,
      now: 80_000,
    })
    const live = {
      activationStatus: "active",
      activatedBy: "ou-1",
      lastHumanActivityAt: 80_000,
      expiresAt: 170_000,
      updatedAt: 80_000,
      deliveryTarget: { sourceMessageId: "live" },
      historyCursor: { afterTimestamp: 80_000 },
    }
    const old = at(40_000, "old")
    const late = { expiresAt: 130_000, sourceTimestamp: 40_000, now: 40_000 }
    await refreshConnectorConversationDeliveryTarget(old, { now: 80_000 })
    await touchConnectorConversation(key, { deliveryTarget: old, ...late })
    expect(await getConnectorConversationState(key)).toMatchObject(live)
    await activateConnectorConversation(old, { activatedBy: "ou-2", ...late })
    expect(await getConnectorConversationState(key)).toMatchObject(live)

    // A topic closed after the old message stays closed.
    await closeConnectorConversation(key, { now: 81_000 })
    await activateConnectorConversation(old, { activatedBy: "ou-2", ...late })
    expect((await getConnectorConversationState(key))?.activationStatus).toBe("inactive")

    // What really came later moves all of it on.
    await activateConnectorConversation(at(90_000, "next"), {
      activatedBy: "ou-3",
      expiresAt: 180_000,
      sourceTimestamp: 90_000,
      now: 90_000,
    })
    expect(await getConnectorConversationState(key)).toMatchObject({
      activationStatus: "active",
      lastHumanActivityAt: 90_000,
      expiresAt: 180_000,
      deliveryTarget: { sourceMessageId: "next" },
    })
  })

  it("creates an inactive target row and never downgrades verified readiness", async () => {
    const initial = await refreshConnectorConversationDeliveryTarget(TARGET, {
      deliveryReadiness: "all_messages_verified",
      now: 1_000,
    })
    expect(initial).toEqual(
      expect.objectContaining({
        activationStatus: "inactive",
        deliveryReadiness: "all_messages_verified",
        createdAt: 1_000,
      })
    )

    const refreshed = await refreshConnectorConversationDeliveryTarget(
      { ...TARGET, sourceMessageId: "om-2", refreshedAt: 2_000 },
      { deliveryReadiness: "mentions_only", now: 2_000 }
    )
    expect(refreshed).toEqual(
      expect.objectContaining({
        deliveryReadiness: "all_messages_verified",
        createdAt: 1_000,
        updatedAt: 2_000,
      })
    )
    expect(refreshed.deliveryTarget.sourceMessageId).toBe("om-2")
  })

  it("stamps account/principal on existing rows and no-ops on missing rows", async () => {
    // Missing row: silently no-op (the delivery-target refresh owns creation).
    await stampConnectorConversationPrincipal(TARGET.address.conversationKey, {
      localAccountId: "acct_a",
      principalId: "fp_1",
    })
    expect(await getConnectorConversationState(TARGET.address.conversationKey)).toBeUndefined()

    await activateConnectorConversation(TARGET, {
      activatedBy: "ou-1",
      expiresAt: 86_401_000,
      now: 1_000,
    })
    await stampConnectorConversationPrincipal(
      TARGET.address.conversationKey,
      { localAccountId: "acct_a", principalId: "fp_1" },
      { now: 2_000 }
    )
    expect(await getConnectorConversationState(TARGET.address.conversationKey)).toEqual(
      expect.objectContaining({ accountId: "acct_a", lastPrincipalId: "fp_1", updatedAt: 2_000 })
    )
  })

  it("captures and retains qqUnionGroupOpenId observation across target refreshes (QQ-12)", async () => {
    const qqTarget: ConversationDeliveryTarget = {
      address: {
        conversationKey: "qq-official:qq-a:group-1",
        platform: "qq-official",
        adapterId: "qq-a",
        scopeKind: "group",
        containerId: "group-1",
      },
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq-a",
        scene: "group",
        sceneId: "group-1",
        unionGroupOpenId: "union-shared-1",
      },
      sourceMessageId: "m1",
      refreshedAt: 1_000,
    }
    const first = await refreshConnectorConversationDeliveryTarget(qqTarget, { now: 1_000 })
    expect(first.qqUnionGroupOpenId).toBe("union-shared-1")

    // A later event omitting unionGroupOpenId must not erase the recorded observation.
    const refreshed = await refreshConnectorConversationDeliveryTarget(
      {
        ...qqTarget,
        sourceMessageId: "m2",
        refreshedAt: 2_000,
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-a",
          scene: "group",
          sceneId: "group-1",
        },
      },
      { now: 2_000 }
    )
    expect(refreshed.qqUnionGroupOpenId).toBe("union-shared-1")
  })

  it("preserves an existing recoveryCursor when live messages touch or reactivate the conversation (A06)", async () => {
    await activateConnectorConversation(TARGET, {
      activatedBy: "ou-1",
      expiresAt: 86_401_000,
      sourceTimestamp: 10_000,
      now: 10_000,
    })
    await touchConnectorConversation(TARGET.address.conversationKey, {
      sourceTimestamp: 50_000,
      now: 50_000,
    })
    const afterTouch = await getConnectorConversationState(TARGET.address.conversationKey)
    expect(afterTouch?.historyCursor).toEqual({ afterTimestamp: 50_000 })
    expect(afterTouch?.recoveryCursor).toEqual({ afterTimestamp: 10_000 })

    await activateConnectorConversation(TARGET, {
      activatedBy: "ou-2",
      expiresAt: 99_000_000,
      sourceTimestamp: 80_000,
      now: 80_000,
    })
    await touchConnectorConversation(TARGET.address.conversationKey, { sourceTimestamp: 20_000 })
    const afterReactivate = await getConnectorConversationState(TARGET.address.conversationKey)
    expect(afterReactivate?.historyCursor).toEqual({ afterTimestamp: 80_000 })
    expect(afterReactivate?.recoveryCursor).toEqual({ afterTimestamp: 10_000 })
  })
})
