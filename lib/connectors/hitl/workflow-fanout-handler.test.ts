import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { enqueueGoverned } from "@/lib/connectors/delivery-gateway"
import { consumeCallbackBindingAtomically } from "@/lib/connectors/callback-authorization"
import {
  deleteFanoutSubscription,
  setSubscriptionEnabled,
} from "@/lib/db/workflow-fanout-subscriptions"
import { recoverPendingWorkflowApprovals } from "./workflow-approval-handler"
import { handleWorkflowFanoutCallback } from "./workflow-fanout-handler"

// Pass-through spy: the real gateway still queues the job, the test can see
// what the handler asked it to authorize.
jest.mock("@/lib/connectors/delivery-gateway", () => {
  const actual = jest.requireActual("@/lib/connectors/delivery-gateway")
  return { ...actual, enqueueGoverned: jest.fn(actual.enqueueGoverned) }
})

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})

async function seedBindingPair() {
  const adapterId = "lark:a"
  const surfaceId = "wffanout:abc"
  const conversationKey = "lark:lark:a:oc_demo"
  const payload = {
    workflowId: "wf_x",
    workflowName: "Deploy Pipeline",
    target: { adapterId, conversationKey },
    createdBy: "claude-tool",
  }
  await recordCallbackBinding({
    adapterId,
    actionId: "wffanoutapp:abc",
    kind: "wf_fanout_approve",
    surfaceId,
    componentId: "approve",
    conversationKey,
    payload,
  })
  await recordCallbackBinding({
    adapterId,
    actionId: "wffanoutcan:abc",
    kind: "wf_fanout_cancel",
    surfaceId,
    componentId: "cancel",
    conversationKey,
    payload,
  })
  return { adapterId, surfaceId, conversationKey }
}

afterAll(dbFixture.dispose)

describe("handleWorkflowFanoutCallback", () => {
  it.each([
    "target-conversation",
    "target-adapter",
    "click-conversation",
    "click-adapter",
    "missing-click",
  ])("refuses a mismatched fan-out destination: %s", async (mismatch) => {
    const { adapterId, conversationKey } = await seedBindingPair()
    const binding = (await getDb()
      .connectorCallbackBindings.where("[adapterId+actionId]")
      .equals([adapterId, "wffanoutapp:abc"])
      .first())!
    if (mismatch === "target-conversation")
      (binding.payload!.target as Record<string, unknown>).conversationKey = "lark:other:elsewhere"
    if (mismatch === "target-adapter")
      (binding.payload!.target as Record<string, unknown>).adapterId = "other"
    await expect(
      handleWorkflowFanoutCallback({
        binding,
        cancelled: false,
        platform: "lark",
        adapterId: mismatch === "click-adapter" ? "other" : adapterId,
        conversationKey:
          mismatch === "missing-click"
            ? undefined
            : mismatch === "click-conversation"
              ? "elsewhere"
              : conversationKey,
      })
    ).rejects.toThrow("does not match")
    expect(await getDb().workflowFanoutSubscriptions.count()).toBe(0)
    expect(await getDb().outboundQueue.count()).toBe(0)
  })

  it("approve path writes the fan-out subscription + drops both bindings + sends confirmation", async () => {
    const { adapterId, surfaceId, conversationKey } = await seedBindingPair()
    const approveBinding = (await getDb()
      .connectorCallbackBindings.where("[adapterId+actionId]")
      .equals([adapterId, "wffanoutapp:abc"])
      .first())!

    await handleWorkflowFanoutCallback({
      binding: approveBinding,
      cancelled: false,
      adapterId,
      platform: "lark",
      conversationKey,
    })

    const subs = await getDb().workflowFanoutSubscriptions.toArray()
    expect(subs).toHaveLength(1)
    expect(subs[0]).toMatchObject({
      workflowId: "wf_x",
      adapterId,
      conversationKey,
      enabled: true,
      createdBy: "claude-tool",
    })

    // ADR-0239: a confirmation of the click, in the conversation it came from.
    expect(enqueueGoverned).toHaveBeenCalledWith(
      expect.objectContaining({
        authorization: { kind: "system-notice", inboundConversationKey: conversationKey },
      })
    )
    const jobs = await getDb().outboundQueue.toArray()
    expect(jobs).toHaveLength(1)
    expect((jobs[0].request.segments[0] as { text: string }).text).toContain("Workflow")
    expect((jobs[0].request.segments[0] as { text: string }).text).toContain("已订阅")

    const remaining = await getDb()
      .connectorCallbackBindings.where("adapterId")
      .equals(adapterId)
      .filter((b) => b.surfaceId === surfaceId)
      .toArray()
    expect(remaining).toHaveLength(2)
    expect(remaining.every((row) => typeof row.consumedAt === "number")).toBe(true)
    expect(
      remaining.find((row) => row.kind === "wf_fanout_approve")?.workflowDispatch
    ).toMatchObject({ status: "settled", decision: "approve" })
  })

  it("cancel path skips the subscription write + sends cancellation", async () => {
    const { adapterId, surfaceId, conversationKey } = await seedBindingPair()
    const cancelBinding = (await getDb()
      .connectorCallbackBindings.where("[adapterId+actionId]")
      .equals([adapterId, "wffanoutcan:abc"])
      .first())!

    await handleWorkflowFanoutCallback({
      binding: cancelBinding,
      cancelled: true,
      adapterId,
      platform: "lark",
      conversationKey,
    })

    expect(await getDb().workflowFanoutSubscriptions.toArray()).toHaveLength(0)
    const jobs = await getDb().outboundQueue.toArray()
    expect((jobs[0].request.segments[0] as { text: string }).text).toContain("已取消")
    const remaining = await getDb()
      .connectorCallbackBindings.where("adapterId")
      .equals(adapterId)
      .filter((b) => b.surfaceId === surfaceId)
      .toArray()
    expect(remaining).toHaveLength(2)
    expect(remaining.every((row) => typeof row.consumedAt === "number")).toBe(true)
    expect(
      remaining.find((row) => row.kind === "wf_fanout_cancel")?.workflowDispatch
    ).toMatchObject({ status: "settled", decision: "cancel" })
  })

  it("acknowledges a committed choice and resumes just the unfinished card", async () => {
    const { adapterId, conversationKey } = await seedBindingPair()
    const binding = (await getDb().connectorCallbackBindings.get(adapterId + ":wffanoutapp:abc"))!
    const onAccepted = jest.fn()
    await handleWorkflowFanoutCallback({
      binding,
      adapterId,
      conversationKey,
      platform: "lark",
      cancelled: false,
      authorizationMode: "audit",
      originatingMessageId: "card",
      onAccepted,
    })
    expect(onAccepted).toHaveBeenCalledTimes(1)
    const table = getDb().connectorCallbackBindings
    expect((await table.get(binding.id))?.workflowDispatch).toMatchObject({
      status: "card_pending",
      cardState: "processed",
    })
    jest.mocked(enqueueGoverned).mockRejectedValueOnce(new Error("offline"))
    await recoverPendingWorkflowApprovals({ ownsAdapter: () => true })
    expect((await table.get(binding.id))?.workflowDispatch?.status).toBe("card_pending")
    await recoverPendingWorkflowApprovals({ ownsAdapter: () => true })
    expect((await table.get(binding.id))?.workflowDispatch?.status).toBe("settled")
    expect(await getDb().workflowFanoutSubscriptions.count()).toBe(1)
    expect(
      (await getDb().outboundQueue.toArray()).filter(
        (row) => row.request.editTargetMessageId === "card"
      )
    ).toHaveLength(1)
  })

  describe("an approval whose confirmation could not be sent", () => {
    const subscribe = async () => {
      const { adapterId, conversationKey } = await seedBindingPair()
      const binding = (await getDb()
        .connectorCallbackBindings.where("[adapterId+actionId]")
        .equals([adapterId, "wffanoutapp:abc"])
        .first())!
      jest.mocked(enqueueGoverned).mockRejectedValueOnce(new Error("offline"))
      await expect(
        handleWorkflowFanoutCallback({
          binding,
          adapterId,
          conversationKey,
          platform: "lark",
          cancelled: false,
          authorizationMode: "audit",
        })
      ).rejects.toThrow("offline")
      const [subscription] = await getDb().workflowFanoutSubscriptions.toArray()
      return { id: subscription!.id, binding }
    }
    const confirmations = async () =>
      (await getDb().outboundQueue.toArray()).filter((job) =>
        job.idempotencyKey.startsWith("wf-fanout-ok:")
      ).length
    const settled = async (id: string) =>
      (await getDb().connectorCallbackBindings.get(id))?.workflowDispatch?.status

    it("has subscribed, and only the confirmation is repeated", async () => {
      const { id, binding } = await subscribe()
      const before = await getDb().workflowFanoutSubscriptions.get(id)
      await recoverPendingWorkflowApprovals({ ownsAdapter: () => true })
      await recoverPendingWorkflowApprovals({ ownsAdapter: () => true })
      expect(await getDb().workflowFanoutSubscriptions.get(id)).toEqual(before)
      expect(await confirmations()).toBe(1)
      expect(await settled(binding.id)).toBe("settled")
    })

    it.each([
      ["switched off", (id: string) => setSubscriptionEnabled(id, false), false],
      ["deleted", (id: string) => deleteFanoutSubscription(id), undefined],
    ])("does not bring back a subscription %s since", async (_, change, enabled) => {
      const { id, binding } = await subscribe()
      await change(id)
      await recoverPendingWorkflowApprovals({ ownsAdapter: () => true })
      expect((await getDb().workflowFanoutSubscriptions.get(id))?.enabled).toBe(enabled)
      expect(await confirmations()).toBe(0)
      expect(await settled(binding.id)).toBe("settled")
    })
  })

  it("recovers a consumed fan-out approval after a crash before subscription write (A08)", async () => {
    const { adapterId, conversationKey } = await seedBindingPair()
    const approveBinding = (await getDb()
      .connectorCallbackBindings.where("[adapterId+actionId]")
      .equals([adapterId, "wffanoutapp:abc"])
      .first())!

    // Simulate atomic consume right before a Host crash (handler never ran yet).
    await consumeCallbackBindingAtomically(approveBinding, Date.now(), {
      decision: "approve",
    })
    const pendingRow = await getDb().connectorCallbackBindings.get(approveBinding.id)
    expect(pendingRow?.consumedAt).toBeDefined()
    expect(pendingRow?.workflowDispatch).toMatchObject({
      status: "pending",
      decision: "approve",
    })
    expect(await getDb().workflowFanoutSubscriptions.count()).toBe(0)

    // Recovery loop resumes pending wf_fanout_approve bindings durably.
    await recoverPendingWorkflowApprovals({ ownsAdapter: () => true })
    const subs = await getDb().workflowFanoutSubscriptions.toArray()
    expect(subs).toHaveLength(1)
    expect(subs[0]).toMatchObject({
      workflowId: "wf_x",
      adapterId,
      conversationKey,
      enabled: true,
    })
    expect(
      (await getDb().connectorCallbackBindings.get(approveBinding.id))?.workflowDispatch
    ).toMatchObject({ status: "settled", decision: "approve" })

    // Second recovery pass is idempotent (no duplicate outbound confirmations).
    const beforeJobs = await getDb().outboundQueue.count()
    await recoverPendingWorkflowApprovals({ ownsAdapter: () => true })
    expect(await getDb().outboundQueue.count()).toBe(beforeJobs)
  })

  it("idempotent on re-approve — second approve refreshes updatedAt without duplicating", async () => {
    const { adapterId, conversationKey } = await seedBindingPair()
    const approve = (await getDb()
      .connectorCallbackBindings.where("[adapterId+actionId]")
      .equals([adapterId, "wffanoutapp:abc"])
      .first())!

    await handleWorkflowFanoutCallback({
      binding: approve,
      cancelled: false,
      adapterId,
      platform: "lark",
      conversationKey,
    })
    // Re-seed for a second tap (the first call wiped the bindings).
    await seedBindingPair()
    const approve2 = (await getDb()
      .connectorCallbackBindings.where("[adapterId+actionId]")
      .equals([adapterId, "wffanoutapp:abc"])
      .first())!
    await handleWorkflowFanoutCallback({
      binding: approve2,
      cancelled: false,
      adapterId,
      platform: "lark",
      conversationKey,
    })

    const subs = await getDb().workflowFanoutSubscriptions.toArray()
    expect(subs).toHaveLength(1)
  })

  it("silently cleans up when the binding payload is malformed", async () => {
    const adapterId = "lark:a"
    const surfaceId = "wffanout:bad"
    await recordCallbackBinding({
      adapterId,
      actionId: "wffanoutapp:bad",
      kind: "wf_fanout_approve",
      surfaceId,
      payload: { broken: true } as never,
    })
    const binding = (await getDb()
      .connectorCallbackBindings.where("[adapterId+actionId]")
      .equals([adapterId, "wffanoutapp:bad"])
      .first())!

    await handleWorkflowFanoutCallback({
      binding,
      cancelled: false,
      adapterId,
      platform: "lark",
      conversationKey: "lark:lark:a:oc_demo",
    })

    expect(await getDb().workflowFanoutSubscriptions.toArray()).toHaveLength(0)
    expect(await getDb().outboundQueue.toArray()).toHaveLength(0)
    expect(
      await getDb().connectorCallbackBindings.where("adapterId").equals(adapterId).toArray()
    ).toHaveLength(0)
  })
})

it("preserves captured QQ interaction authority in its confirmation", async () => {
  const conversationKey = "qq-official:qq:chat"
  const deliveryTarget = {
    address: {
      platform: "qq-official" as const,
      adapterId: "qq",
      conversationKey,
      scopeKind: "group" as const,
      containerId: "chat",
    },
    conversationRef: {
      platform: "qq-official" as const,
      adapterId: "qq",
      scene: "group",
      sceneId: "chat",
      eventId: "press",
      receivedAt: Date.now(),
    },
    refreshedAt: Date.now(),
  }
  await handleWorkflowFanoutCallback({
    adapterId: "qq",
    platform: "qq-official",
    conversationKey,
    deliveryTarget,
    cancelled: true,
    binding: {
      id: "qq:cancel",
      adapterId: "qq",
      actionId: "cancel",
      kind: "wf_fanout_cancel",
      surfaceId: "qq-surface",
      conversationKey,
      createdAt: Date.now(),
      payload: {
        workflowId: "wf",
        target: { adapterId: "qq", conversationKey: "qq-official:qq:chat" },
        createdBy: "user",
      },
    },
  })
  const jobs = await getDb().outboundQueue.toArray()
  expect(jobs).toHaveLength(1)
  expect(jobs[0]!.request.conversationRef).toEqual(deliveryTarget.conversationRef)
  expect(jobs[0]!.request.deliveryTarget).toEqual(deliveryTarget)
})
