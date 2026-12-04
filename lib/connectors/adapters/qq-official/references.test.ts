import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  createQQGatewaySessionStore,
  findQQReference,
  loadQQPassiveReplies,
  persistQQPassiveReply,
  recordQQReference,
  unpersistQQPassiveReply,
} from "./references"
import { __resetQQMsgSeqForTesting, qqPassiveReplyCount } from "./serialize"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const scope = { adapterId: "qq-1", scene: "group" as const, sceneId: "group" }

describe("QQ durable quote references", () => {
  it("stores both directions independently of adapter instance memory", async () => {
    await recordQQReference(scope, "real-id", "REFIDX_own==")
    const db = getDb()
    db.close()
    await db.open()
    expect(await findQQReference(scope, { messageId: "real-id" })).toEqual({
      messageId: "real-id",
      referenceIndex: "REFIDX_own==",
    })
    expect(await findQQReference(scope, { referenceIndex: "REFIDX_own==" })).toEqual({
      messageId: "real-id",
      referenceIndex: "REFIDX_own==",
    })
    expect(
      await findQQReference({ ...scope, adapterId: "other" }, { messageId: "real-id" })
    ).toBeUndefined()
    expect(
      await findQQReference({ ...scope, sceneId: "other" }, { referenceIndex: "REFIDX_own==" })
    ).toBeUndefined()
    expect(
      await findQQReference({ ...scope, scene: "c2c" }, { messageId: "real-id" })
    ).toBeUndefined()
    expect(
      (await getDb().inboundLedger.toArray()).every((row) => row.namespace === "qq-reference")
    ).toBe(true)
  })

  it("fails conservatively on conflicting mappings and concurrent duplicate records", async () => {
    await Promise.all([
      recordQQReference(scope, "first", "REFIDX_same"),
      recordQQReference(scope, "first", "REFIDX_same"),
    ])
    expect(await findQQReference(scope, { messageId: "first" })).toBeDefined()
    await recordQQReference(scope, "second", "REFIDX_same")
    expect(await findQQReference(scope, { messageId: "first" })).toBeUndefined()
    expect(await findQQReference(scope, { messageId: "second" })).toBeUndefined()
    expect(await findQQReference(scope, { referenceIndex: "REFIDX_same" })).toBeUndefined()
    await recordQQReference(scope, "first", "REFIDX_same")
    expect(await findQQReference(scope, { messageId: "first" })).toBeUndefined()
  })

  it("bounds retained mappings and never stores blank or control-character indexes", async () => {
    await recordQQReference(scope, "bad", "\nsecret")
    expect(await findQQReference(scope, { messageId: "bad" })).toBeUndefined()
    for (let i = 0; i < 4; i++) await recordQQReference(scope, `id-${i}`, `REFIDX_${i}`, 4)
    expect(
      await getDb().inboundLedger.where("namespace").equals("qq-reference").count()
    ).toBeLessThanOrEqual(4)
    expect(await findQQReference(scope, { messageId: "id-3" })).toBeDefined()
  })

  it("scopes qq-reference cap pruning per adapter so another bot's traffic cannot evict this bot (QQ-A16 sibling)", async () => {
    const otherScope = { adapterId: "qq-other", scene: "group" as const, sceneId: "group" }
    await recordQQReference(scope, "mine", "REFIDX_mine")
    for (let i = 0; i < 6; i++) await recordQQReference(otherScope, `o-${i}`, `REFIDX_o_${i}`, 2)
    expect(await findQQReference(scope, { messageId: "mine" })).toEqual({
      messageId: "mine",
      referenceIndex: "REFIDX_mine",
    })
  })

  it("persists, reloads, and rolls back passive reply quotas isolated per adapter (QQ-A04)", async () => {
    __resetQQMsgSeqForTesting()
    const expiresAt = Date.now() + 60_000
    await persistQQPassiveReply("bot-a", "shared-msg", "k1", expiresAt)
    await persistQQPassiveReply("bot-a", "shared-msg", "k2", expiresAt)
    await persistQQPassiveReply("bot-b", "shared-msg", "kb", expiresAt)
    __resetQQMsgSeqForTesting()
    await loadQQPassiveReplies("bot-a", "shared-msg")
    expect(qqPassiveReplyCount("shared-msg", "bot-a")).toBe(2)
    expect(qqPassiveReplyCount("shared-msg", "bot-b")).toBe(0)
    await unpersistQQPassiveReply("bot-a", "shared-msg", "k2")
    __resetQQMsgSeqForTesting()
    await loadQQPassiveReplies("bot-a", "shared-msg")
    expect(qqPassiveReplyCount("shared-msg", "bot-a")).toBe(1)
  })

  it("persists and invalidates durable gateway sessions across intent changes and clear() (QQ-06)", async () => {
    const store = createQQGatewaySessionStore("bot-a", 12345)
    await store.save({ sessionId: "sess-1", sequence: 42, selfId: "bot-self-1" })
    await expect(store.load()).resolves.toEqual({
      sessionId: "sess-1",
      sequence: 42,
      selfId: "bot-self-1",
    })
    // Changing intents invalidates the stored session so IDENTIFY runs with new intents.
    const changedIntents = createQQGatewaySessionStore("bot-a", 99999)
    await expect(changedIntents.load()).resolves.toBeNull()
    await store.clear()
    await expect(store.load()).resolves.toBeNull()
  })
})
