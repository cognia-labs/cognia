/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import { recoverActiveConversationHistory } from "./history-recovery"

jest.mock("./runtime", () => ({
  findSessionByConversationKey: jest.fn(async () => undefined),
  insertInboundMessage: jest.fn(async () => undefined),
}))

const TARGET = {
  address: {
    conversationKey: "lark:lk-1:oc-1:omt-1",
    platform: "lark" as const,
    adapterId: "lk-1",
    scopeKind: "thread" as const,
    containerId: "oc-1",
    topicId: "omt-1",
  },
  conversationRef: { platform: "lark" as const, adapterId: "lk-1", channelId: "oc-1" },
  refreshedAt: 1,
}

function event(
  messageId: string,
  timestamp: number,
  conversationKey = TARGET.address.conversationKey
) {
  return {
    platform: "lark",
    adapterId: "lk-1",
    selfId: "bot",
    messageId,
    conversationRef: TARGET.conversationRef,
    conversationKey,
    conversationAddress: { ...TARGET.address, conversationKey },
    sender: { id: "u-1", platform: "lark", adapterId: "lk-1", remoteUserId: "ou-1" },
    channel: { id: conversationKey, kind: "thread" },
    segments: [{ type: "text", text: messageId }],
    plainText: messageId,
    mentions: { selfMentioned: false, users: [] },
    timestamp,
    raw: {},
  } satisfies NormalizedInboundEvent
}

describe("active conversation history recovery", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    await getDb().connectorConversationStates.put({
      conversationKey: TARGET.address.conversationKey,
      adapterId: "lk-1",
      activationStatus: "active",
      expiresAt: 200_000,
      deliveryReadiness: "all_messages_verified",
      deliveryTarget: TARGET,
      historyCursor: { afterTimestamp: 10_000 },
      createdAt: 1,
      updatedAt: 1,
    })
  })

  it("advances independent rooms in parallel without rolling back a newer checkpoint", async () => {
    const table = getDb().connectorConversationStates
    const key = TARGET.address.conversationKey
    const first = (await table.get(key))!
    await table.put({
      ...first,
      conversationKey: key + "2",
      deliveryTarget: { ...TARGET, address: { ...TARGET.address, conversationKey: key + "2" } },
    })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchHistoryPage = jest.fn(async (target: typeof TARGET) => {
      if (target.address.conversationKey === key) await blocked
      return { events: [event("recent", 90_000, target.address.conversationKey)] }
    })
    const work = recoverActiveConversationHistory(
      {
        listAdapters: () => [{ id: "lk-1", fetchHistoryPage } as unknown as PlatformAdapter],
        dispatchBackfilledInbound: async () => "executed",
      },
      { now: 100_000 }
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    const calls = fetchHistoryPage.mock.calls.length
    await table.update(key, {
      historyCursor: { afterTimestamp: 120_000 },
      recoveryCursor: { afterTimestamp: 110_000 },
    })
    release()
    await work
    expect(calls).toBe(2)
    expect(await table.get(key)).toMatchObject({
      historyCursor: { afterTimestamp: 120_000 },
      recoveryCursor: { afterTimestamp: 110_000 },
    })
  })

  it("continues after 20 pages without resetting the per-room execution budget", async () => {
    let n = 0
    const fetchHistoryPage = async () => ({
      events: [event("page-" + ++n, 40_000 + n)],
      ...(n < 21 ? { nextCursor: { kind: "timestamp", pageToken: String(n) } } : {}),
    })
    const result = await recoverActiveConversationHistory(
      {
        listAdapters: () => [{ id: "lk-1", fetchHistoryPage } as unknown as PlatformAdapter],
        dispatchBackfilledInbound: async () => "executed",
      },
      { now: 100_000, executionLimit: 1 }
    )
    expect(result).toEqual({ conversations: 1, executed: 1, historyOnly: 20 })
    expect(
      (await getDb().connectorConversationStates.get(TARGET.address.conversationKey))
        ?.recoveryCursor
    ).toEqual({ afterTimestamp: 40_021 })
  })

  it("uses the persisted target, filters scope, executes up to the limit, and checkpoints time", async () => {
    const fetchHistoryPage = jest.fn(async () => ({
      events: [
        event("old", 20_000),
        event("recent-1", 90_000),
        {
          ...event("bot", 92_000),
          sender: {
            ...event("bot", 92_000).sender,
            remoteUserId: "cli_other_bot",
            kind: "bot" as const,
          },
        },
        event("wrong", 95_000, "lark:lk-1:oc-1:omt-2"),
        event("recent-2", 100_000),
      ],
    }))
    const dispatched: string[] = []
    const result = await recoverActiveConversationHistory(
      {
        listAdapters: () => [
          {
            id: "lk-1",
            fetchHistoryPage,
          } as unknown as PlatformAdapter,
        ],
        dispatchBackfilledInbound: async (value) => {
          dispatched.push(value.messageId)
        },
      },
      { now: 110_000, catchupMs: 30_000, executionLimit: 1 }
    )

    expect(fetchHistoryPage).toHaveBeenCalledWith(
      TARGET,
      { kind: "timestamp", afterTimestamp: 10_000 },
      { max: 50 }
    )
    expect(dispatched).toEqual(["recent-1"])
    expect(result).toEqual({ conversations: 1, executed: 1, historyOnly: 3 })
    expect(await getDb().connectorInboundJobs.where("status").equals("history_only").count()).toBe(
      3
    )
    expect(await getDb().connectorConversationStates.get(TARGET.address.conversationKey)).toEqual(
      expect.objectContaining({ historyCursor: { afterTimestamp: 100_000 } })
    )
  })

  it("W04: executes human safety stop commands past cutoff/limit and recovers topics that expired during outage", async () => {
    await getDb().connectorConversationStates.update(TARGET.address.conversationKey, {
      expiresAt: 100_000,
      historyCursor: { afterTimestamp: 10_000 },
    })
    const fetchHistoryPage = jest.fn(async () => ({
      events: [
        { ...event("old-goal-stop", 15_000), plainText: "/goal stop" },
        event("before-expiry", 95_000),
        event("after-expiry-chat", 105_000),
        { ...event("after-expiry-silent", 106_000), plainText: "/mode silent" },
      ],
    }))
    const dispatched: string[] = []
    const result = await recoverActiveConversationHistory(
      {
        listAdapters: () => [
          {
            id: "lk-1",
            fetchHistoryPage,
          } as unknown as PlatformAdapter,
        ],
        dispatchBackfilledInbound: async (value) => {
          dispatched.push(value.messageId)
        },
      },
      { now: 120_000, catchupMs: 30_000, executionLimit: 1 }
    )

    expect(dispatched).toEqual(["old-goal-stop", "before-expiry", "after-expiry-silent"])
    expect(result).toEqual({ conversations: 1, executed: 3, historyOnly: 1 })
    const historyJob = await getDb()
      .connectorInboundJobs.where("status")
      .equals("history_only")
      .first()
    expect(historyJob?.sourceMessageId).toBe("after-expiry-chat")
    expect(historyJob?.recoveryReason).toBe("history_catchup_topic_expired")
  })

  it("IM03/A06: freezes recoveryCursor on dispatch failure, isolates broken conversations, skips deduped budget, and covers DMs", async () => {
    // Seed an independent recoveryCursor earlier than the live historyCursor.
    await getDb().connectorConversationStates.update(TARGET.address.conversationKey, {
      historyCursor: { afterTimestamp: 95_000 },
      recoveryCursor: { afterTimestamp: 10_000 },
    })

    // Seed a broken conversation whose fetchHistoryPage throws, and an inactive DM scope.
    const brokenKey = "lark:lk-1:oc-broken"
    await getDb().connectorConversationStates.put({
      conversationKey: brokenKey,
      adapterId: "lk-1",
      activationStatus: "active",
      deliveryReadiness: "all_messages_verified",
      deliveryTarget: {
        address: {
          conversationKey: brokenKey,
          platform: "lark",
          adapterId: "lk-1",
          scopeKind: "group",
          containerId: "oc-broken",
        },
        conversationRef: { platform: "lark", adapterId: "lk-1", channelId: "oc-broken" },
        refreshedAt: 1,
      },
      recoveryCursor: { afterTimestamp: 10_000 },
      createdAt: 1,
      updatedAt: 1,
    })

    const dmKey = "lark:lk-1:oc-dm-1"
    await getDb().connectorConversationStates.put({
      conversationKey: dmKey,
      adapterId: "lk-1",
      activationStatus: "inactive",
      deliveryReadiness: "all_messages_verified",
      deliveryTarget: {
        address: {
          conversationKey: dmKey,
          platform: "lark",
          adapterId: "lk-1",
          scopeKind: "private",
          containerId: "oc-dm-1",
        },
        conversationRef: {
          platform: "lark",
          adapterId: "lk-1",
          channelId: "oc-dm-1",
          channelKind: "private",
        },
        refreshedAt: 1,
      },
      recoveryCursor: { afterTimestamp: 10_000 },
      createdAt: 1,
      updatedAt: 1,
    })

    const fetchHistoryPage = jest.fn(async (target) => {
      if (target.address.conversationKey === brokenKey) {
        throw new Error("feishu 503")
      }
      if (target.address.conversationKey === dmKey) {
        return {
          events: [
            {
              ...event("dm-dup", 85_000, dmKey),
              channel: { id: dmKey, kind: "private" as const, platformChannelId: "oc-dm-1" },
            },
            {
              ...event("dm-new-1", 88_000, dmKey),
              channel: { id: dmKey, kind: "private" as const, platformChannelId: "oc-dm-1" },
            },
            {
              ...event("dm-new-2", 90_000, dmKey),
              channel: { id: dmKey, kind: "private" as const, platformChannelId: "oc-dm-1" },
            },
            {
              ...event("dm-over-limit", 92_000, dmKey),
              channel: { id: dmKey, kind: "private" as const, platformChannelId: "oc-dm-1" },
            },
          ],
        }
      }
      return {
        events: [event("ok-1", 85_000), event("fail-2", 90_000), event("after-fail-3", 95_000)],
      }
    })

    const result = await recoverActiveConversationHistory(
      {
        listAdapters: () => [{ id: "lk-1", fetchHistoryPage } as unknown as PlatformAdapter],
        dispatchBackfilledInbound: async (value) => {
          if (value.messageId === "dm-dup") return "deduped"
          if (value.messageId === "fail-2") return "failed"
          return "executed"
        },
      },
      { now: 110_000, catchupMs: 40_000, executionLimit: 2 }
    )

    // Deduped dm-dup did NOT burn executionLimit=2 (so dm-new-1 + dm-new-2 executed and dm-over-limit became historyOnly);
    // in TARGET, ok-1 and after-fail-3 executed while fail-2 failed and froze recoveryCursor at 85_000.
    expect(result).toEqual({ conversations: 3, executed: 4, historyOnly: 1 })
    // Thread cursor stopped at ok-1 (85_000) instead of advancing past fail-2 (90_000).
    expect(
      (await getDb().connectorConversationStates.get(TARGET.address.conversationKey))
        ?.recoveryCursor
    ).toEqual({ afterTimestamp: 85_000 })
    // Broken conversation cursor stayed at 10_000 while DM advanced to 92_000.
    expect((await getDb().connectorConversationStates.get(brokenKey))?.recoveryCursor).toEqual({
      afterTimestamp: 10_000,
    })
    expect((await getDb().connectorConversationStates.get(dmKey))?.recoveryCursor).toEqual({
      afterTimestamp: 92_000,
    })
  })

  it("ADV10: still fetches and executes post-expiry safety commands when recoveryCursor already reached expiresAt", async () => {
    await getDb().connectorConversationStates.update(TARGET.address.conversationKey, {
      expiresAt: 100_000,
      recoveryCursor: { afterTimestamp: 100_000 },
      historyCursor: { afterTimestamp: 100_000 },
    })
    const fetchHistoryPage = jest.fn(async () => ({
      events: [
        event("post-expiry-normal", 101_000),
        { ...event("post-expiry-stop", 102_000), plainText: "/goal stop" },
      ],
    }))
    const dispatched: string[] = []
    const result = await recoverActiveConversationHistory(
      {
        listAdapters: () => [{ id: "lk-1", fetchHistoryPage } as unknown as PlatformAdapter],
        dispatchBackfilledInbound: async (value) => {
          dispatched.push(value.messageId)
          return "executed"
        },
      },
      { now: 120_000, catchupMs: 30_000, executionLimit: 10 }
    )
    expect(fetchHistoryPage).toHaveBeenCalledTimes(1)
    expect(dispatched).toEqual(["post-expiry-stop"])
    expect(result).toEqual({ conversations: 1, executed: 1, historyOnly: 1 })

    // Ancient expired topic outside catchup cutoff with no active run binding is NOT endlessly re-polled.
    fetchHistoryPage.mockClear()
    await getDb().connectorConversationStates.update(TARGET.address.conversationKey, {
      expiresAt: 10_000,
    })
    const staleResult = await recoverActiveConversationHistory(
      {
        listAdapters: () => [{ id: "lk-1", fetchHistoryPage } as unknown as PlatformAdapter],
        dispatchBackfilledInbound: async () => "executed",
      },
      { now: 120_000, catchupMs: 30_000, executionLimit: 10 }
    )
    expect(fetchHistoryPage).not.toHaveBeenCalled()
    expect(staleResult).toEqual({ conversations: 0, executed: 0, historyOnly: 0 })
  })
})
