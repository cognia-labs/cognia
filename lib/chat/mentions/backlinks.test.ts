/** @jest-environment jsdom */

import {
  EMPTY_BACKLINKS,
  EMPTY_MESSAGE_BACKLINKS,
  entityBacklinkTarget,
  loadBacklinks,
  loadMessageBacklinks,
  sessionBacklinkTarget,
} from "./backlinks"
import { putMentionLinks, type MentionLinkRow } from "@/lib/db/mention-links"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

jest.setTimeout(30_000)

describe("backlink targets", () => {
  // A `@memory:` pick records `{ kind: "entity", id: "memory:mem_1" }` — this
  // is the only place that composition is spelled.
  it("addresses a record the way its ContextRef does", () => {
    expect(entityBacklinkTarget("memory", "mem_1")).toEqual({
      refKind: "entity",
      refId: "memory:mem_1",
    })
  })

  it("addresses a conversation as the session entity", () => {
    expect(sessionBacklinkTarget("s_1")).toEqual({ refKind: "entity", refId: "session:s_1" })
  })
})

describe("loadBacklinks", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await getDb().mentionLinks.clear()
    await getDb().sessions.clear()
  })
  afterAll(dbFixture.dispose)

  const link = (over: Partial<MentionLinkRow> = {}): MentionLinkRow =>
    ({
      linkId: `${over.messageId ?? "m1"}|${over.sessionId ?? "s1"}`,
      refKind: "entity",
      refId: "memory:mem_1",
      messageId: "m1",
      sessionId: "s1",
      projectId: "p",
      createdAt: 1_000,
      ...over,
    }) as MentionLinkRow

  const target = entityBacklinkTarget("memory", "mem_1")

  it("is empty for a record nothing referenced", async () => {
    expect(await loadBacklinks(target)).toEqual(EMPTY_BACKLINKS)
  })

  it("groups by conversation and counts the turns", async () => {
    await getDb().sessions.put({ id: "s1", title: "Indexing work", updatedAt: 1 } as never)
    await putMentionLinks([
      link({ messageId: "a", createdAt: 1 }),
      link({ messageId: "b", createdAt: 2 }),
    ])
    const summary = await loadBacklinks(target)
    expect(summary.total).toBe(2)
    expect(summary.conversations).toBe(1)
    expect(summary.groups).toHaveLength(1)
    expect(summary.groups[0]).toMatchObject({
      sessionId: "s1",
      sessionTitle: "Indexing work",
      count: 2,
    })
  })

  // Rows arrive newest-first, so the first per session is both the newest
  // citation and the one a jump should land on.
  it("points each group at its newest citing turn", async () => {
    await putMentionLinks([
      link({ messageId: "old", createdAt: 1 }),
      link({ messageId: "new", createdAt: 5 }),
    ])
    expect((await loadBacklinks(target)).groups[0].messageId).toBe("new")
  })

  it("orders conversations by their newest citation", async () => {
    await putMentionLinks([
      link({ messageId: "a", sessionId: "s1", createdAt: 1 }),
      link({ messageId: "b", sessionId: "s2", createdAt: 9 }),
    ])
    expect((await loadBacklinks(target)).groups.map((g) => g.sessionId)).toEqual(["s2", "s1"])
  })

  // A turn citing an earlier turn of its own chat is a real citation but not a
  // backlink in the sense the badge means: "who ELSE reached for this".
  it("can leave out the conversation being displayed", async () => {
    await putMentionLinks([
      link({ messageId: "a", sessionId: "s1" }),
      link({ messageId: "b", sessionId: "s2" }),
    ])
    const summary = await loadBacklinks(target, { excludeSessionId: "s1" })
    expect(summary.groups.map((g) => g.sessionId)).toEqual(["s2"])
    expect(summary.total).toBe(1)
  })

  // The count is still true; dropping the row would silently under-report.
  it("keeps a citing conversation that no longer exists", async () => {
    await putMentionLinks([link({ messageId: "a", sessionId: "vanished" })])
    const summary = await loadBacklinks(target)
    expect(summary.groups[0]).toMatchObject({ sessionId: "vanished", sessionTitle: "vanished" })
  })

  it("falls back to the id for an untitled conversation", async () => {
    await getDb().sessions.put({ id: "s1", title: "", updatedAt: 1 } as never)
    await putMentionLinks([link({ messageId: "a" })])
    expect((await loadBacklinks(target)).groups[0].sessionTitle).toBe("s1")
  })

  it("does not mix up two records", async () => {
    await putMentionLinks([
      link({ messageId: "a", refId: "memory:mem_1" }),
      link({ messageId: "b", refId: "memory:other", linkId: "other" }),
    ])
    expect((await loadBacklinks(target)).total).toBe(1)
  })

  // The bug: the newest 50 rows were read before excluding and grouping, so
  // one busy conversation hid every other.
  it("counts every conversation, not only those among the newest 50 turns", async () => {
    await putMentionLinks([
      link({ linkId: "quiet", messageId: "quiet", sessionId: "s2", createdAt: 1 }),
      ...Array.from({ length: 50 }, (_, i) =>
        link({ linkId: `busy${i}`, messageId: `busy${i}`, sessionId: "s1", createdAt: 10 + i })
      ),
    ])
    const summary = await loadBacklinks(target)
    expect(summary.conversations).toBe(2)
    expect(summary.total).toBe(51)
    expect(summary.groups.map((g) => g.sessionId)).toEqual(["s1", "s2"])
  })

  it("excludes the displayed conversation before counting what is left", async () => {
    await putMentionLinks([
      link({ linkId: "other", messageId: "other", sessionId: "s2", createdAt: 1 }),
      ...Array.from({ length: 50 }, (_, i) =>
        link({ linkId: `self${i}`, messageId: `self${i}`, sessionId: "s1", createdAt: 10 + i })
      ),
    ])
    const summary = await loadBacklinks(target, { excludeSessionId: "s1" })
    expect(summary).toMatchObject({ conversations: 1, total: 1 })
    expect(summary.groups.map((g) => g.sessionId)).toEqual(["s2"])
  })

  it("lists at most the limit, but still counts them all", async () => {
    await putMentionLinks(
      Array.from({ length: 3 }, (_, i) =>
        link({ linkId: `l${i}`, messageId: `m${i}`, sessionId: `s${i}`, createdAt: i })
      )
    )
    const summary = await loadBacklinks(target, { limit: 2 })
    expect(summary.groups.map((g) => g.sessionId)).toEqual(["s2", "s1"])
    expect(summary.conversations).toBe(3)
  })
})

// E06: a conversation's own messages, picked one by one elsewhere, were cited
// under keys the conversation chip never reads.
describe("loadMessageBacklinks", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await getDb().mentionLinks.clear()
    await getDb().sessions.clear()
    await getDb().messages.clear()
  })
  afterAll(dbFixture.dispose)

  /** A citation of `refId` made by `messageId` in `sessionId`. */
  const cite = (refId: string, messageId: string, sessionId: string, createdAt: number) =>
    ({
      linkId: `${messageId}\u0000entity\u0000${refId}`,
      refKind: "entity",
      refId,
      messageId,
      sessionId,
      projectId: "p",
      createdAt,
    }) as MentionLinkRow

  async function seedMessage(id: string, sessionId: string, text: string, role = "assistant") {
    await getDb().messages.put({
      id,
      sessionId,
      projectId: "p",
      role,
      parts: [{ type: "text", text }],
      createdAt: 1,
    } as never)
  }

  beforeEach(async () => {
    await seedMessage("a1", "src", "Use a write-through cache.")
    await seedMessage("a2", "src", "Roll back the migration first.")
    await seedMessage("u1", "src", "How do we keep reads fast?", "user")
    await getDb().sessions.bulkPut([
      { id: "x", title: "Caching review", updatedAt: 1 },
      { id: "y", title: "Incident notes", updatedAt: 1 },
    ] as never)
  })

  it("is empty for a conversation none of whose messages were cited", async () => {
    expect(await loadMessageBacklinks("src")).toEqual(EMPTY_MESSAGE_BACKLINKS)
  })

  it("finds messages cited whole, by their typed words and by a tool result", async () => {
    await putMentionLinks([
      cite("message:src#a1", "x1", "x", 3_000),
      cite("prompt:src#u1", "y1", "y", 2_000),
      cite("result:a2:0", "y2", "y", 1_000),
    ])
    const summary = await loadMessageBacklinks("src")
    expect(summary.messages.map((message) => message.messageId)).toEqual(["a1", "u1", "a2"])
    expect(summary.cited).toBe(3)
    expect(summary.messages[0]!.title).toBe("assistant: Use a write-through cache.")
    expect(summary.messages[0]!.citedBy.groups).toEqual([
      expect.objectContaining({ sessionId: "x", sessionTitle: "Caching review", messageId: "x1" }),
    ])
  })

  it("counts a turn once, however many of the conversation's keys it cited", async () => {
    // One turn cited a1 whole and its typed words, and a2 too.
    await putMentionLinks([
      cite("message:src#a1", "x1", "x", 3_000),
      cite("prompt:src#a1", "x1", "x", 3_000),
      cite("message:src#a2", "x1", "x", 3_000),
    ])
    const summary = await loadMessageBacklinks("src")
    expect(summary.turns).toBe(1)
    expect(summary.conversations).toBe(1)
    const a1 = summary.messages.find((message) => message.messageId === "a1")!
    expect(a1.citedBy.total).toBe(1)
    expect(a1.citedBy.groups[0]!.count).toBe(1)
  })

  it("leaves out citations made inside the conversation itself", async () => {
    await putMentionLinks([cite("message:src#a1", "u9", "src", 3_000)])
    expect(await loadMessageBacklinks("src")).toEqual(EMPTY_MESSAGE_BACKLINKS)
  })

  it("does not take another conversation's messages, even with a shared id prefix", async () => {
    await seedMessage("b1", "src2", "Elsewhere.")
    await putMentionLinks([
      cite("message:src2#b1", "x1", "x", 3_000),
      cite("result:b1:0", "x2", "x", 2_000),
    ])
    expect(await loadMessageBacklinks("src")).toEqual(EMPTY_MESSAGE_BACKLINKS)
  })

  it("lists the newest-cited messages first and counts every one beyond the limit", async () => {
    await putMentionLinks([
      cite("message:src#a1", "x1", "x", 1_000),
      cite("message:src#a2", "y1", "y", 3_000),
      cite("message:src#u1", "y2", "y", 2_000),
    ])
    const summary = await loadMessageBacklinks("src", { limit: 2 })
    expect(summary.messages.map((message) => message.messageId)).toEqual(["a2", "u1"])
    expect(summary.cited).toBe(3)
    expect(summary.conversations).toBe(2)
  })
})
