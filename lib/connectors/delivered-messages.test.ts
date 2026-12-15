/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  DELIVERED_LEDGER_NAMESPACE,
  LANDED_CHAT_LEDGER_NAMESPACE,
  findDeliveredConversationKey,
  landedChatsOf,
  recordDeliveredMessage,
  wasDeliveredByUs,
} from "./delivered-messages"

// The storage-failure case closes the connection and installs per-table spies.
const fixture = createRecreatedDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

describe("delivered-messages ledger", () => {
  it("records a delivered id under the outbound namespace and finds it again", async () => {
    await recordDeliveredMessage("tg-1", "telegram:tg-1:100", "42")
    await expect(wasDeliveredByUs("tg-1", "telegram:tg-1:100", "42")).resolves.toBe(true)
    const rows = await getDb().inboundLedger.toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0].namespace).toBe(DELIVERED_LEDGER_NAMESPACE)
  })

  it("scopes by conversation — the same id in another chat is not ours", async () => {
    await recordDeliveredMessage("tg-1", "telegram:tg-1:100", "42")
    await expect(wasDeliveredByUs("tg-1", "telegram:tg-1:200", "42")).resolves.toBe(false)
  })

  it("scopes by adapter", async () => {
    await recordDeliveredMessage("tg-1", "telegram:tg-1:100", "42")
    await expect(wasDeliveredByUs("tg-2", "telegram:tg-1:100", "42")).resolves.toBe(false)
  })

  it("does not collide with the inbound namespace", async () => {
    await getDb().inboundLedger.add({
      id: "tg-1:inbound:telegram:tg-1:100#42",
      adapterId: "tg-1",
      namespace: "inbound",
      platformMessageId: "telegram:tg-1:100#42",
      receivedAt: Date.now(),
    })
    await expect(wasDeliveredByUs("tg-1", "telegram:tg-1:100", "42")).resolves.toBe(false)
  })

  it("is idempotent on repeated records", async () => {
    await recordDeliveredMessage("tg-1", "telegram:tg-1:100", "42")
    await recordDeliveredMessage("tg-1", "telegram:tg-1:100", "42")
    expect(await getDb().inboundLedger.count()).toBe(1)
  })

  it("ignores empty ids without touching the ledger", async () => {
    await recordDeliveredMessage("", "telegram:tg-1:100", "42")
    await recordDeliveredMessage("tg-1", "", "42")
    await recordDeliveredMessage("tg-1", "telegram:tg-1:100", "")
    expect(await getDb().inboundLedger.count()).toBe(0)
    await expect(wasDeliveredByUs("", "c", "42")).resolves.toBe(false)
    await expect(wasDeliveredByUs("tg-1", "", "42")).resolves.toBe(false)
    await expect(wasDeliveredByUs("tg-1", "c", "")).resolves.toBe(false)
  })

  it("records the chat a delivery landed in, once per conversation and chat", async () => {
    const person = "lark:bot-1:ou_person"
    await recordDeliveredMessage("bot-1", person, "om_1", "oc_dm")
    await recordDeliveredMessage("bot-1", person, "om_2", "oc_dm")
    await recordDeliveredMessage("bot-1", "lark:bot-1:oc_group", "om_3", "oc_group")
    await expect(landedChatsOf("bot-1", person)).resolves.toEqual(["oc_dm"])
    await expect(landedChatsOf("bot-1", "lark:bot-1:oc_group")).resolves.toEqual(["oc_group"])
    await expect(landedChatsOf("bot-2", person)).resolves.toEqual([])
    const landed = await getDb()
      .inboundLedger.where("namespace")
      .equals(LANDED_CHAT_LEDGER_NAMESPACE)
      .count()
    expect(landed).toBe(2)
    await expect(wasDeliveredByUs("bot-1", person, "om_2")).resolves.toBe(true)
  })

  it("records a landed chat without a message id, and nothing for an empty conversation", async () => {
    await recordDeliveredMessage("bot-1", "lark:bot-1:ou_p", "", "oc_dm")
    await expect(landedChatsOf("bot-1", "lark:bot-1:ou_p")).resolves.toEqual(["oc_dm"])
    expect(await getDb().inboundLedger.count()).toBe(1)
    await expect(landedChatsOf("bot-1", "")).resolves.toEqual([])
  })

  it("swallows storage failures on both paths", async () => {
    await getDb().close()
    // With the connection closed Dexie auto-reopens; force a hard failure by
    // deleting the database mid-flight and asserting neither call throws.
    const failing = getDb()
    jest.spyOn(failing.inboundLedger, "add").mockRejectedValueOnce(new Error("boom"))
    await expect(recordDeliveredMessage("tg-1", "telegram:tg-1:100", "42")).resolves.toBeUndefined()
    jest.spyOn(failing.inboundLedger, "where").mockImplementationOnce(() => {
      throw new Error("boom")
    })
    await expect(wasDeliveredByUs("tg-1", "telegram:tg-1:100", "42")).resolves.toBe(false)
  })

  it("resolves the owning conversationKey for a delivered platform message id (IM11)", async () => {
    await recordDeliveredMessage("lark-1", "lark:lark-1:oc_chat_7:om_root_1", "om_bot_reply_9")
    await expect(findDeliveredConversationKey("lark-1", "om_bot_reply_9")).resolves.toBe(
      "lark:lark-1:oc_chat_7:om_root_1"
    )
    await expect(findDeliveredConversationKey("lark-2", "om_bot_reply_9")).resolves.toBeUndefined()
    await expect(findDeliveredConversationKey("lark-1", "om_missing")).resolves.toBeUndefined()
  })
})
