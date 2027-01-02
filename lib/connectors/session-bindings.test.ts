/**
 * Tests for lib/connectors/session-bindings.ts — IM conversation ↔ ChatSession
 * binding lookups (control-plane multi-session).
 */

import {
  migrateLegacyConversationListState,
  resolveConversationLinkSession,
  findOriginSession,
  findSessionByConversationKey,
  listSessionsByConversationKey,
  listSessionsByConversationChat,
  findActiveSessionForConversation,
  createPlatformSession,
  refreshPlatformSessionBinding,
  listSiblingConversations,
  listCrossChannelContinuableSessions,
  rebindConversationToSession,
} from "./session-bindings"
import { SshWorkspaceChannelRefusal } from "./ssh-workspace-channel"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { ChatSession } from "@cognia/agent-config-types"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { createManagedWorkspaceContext } from "@/lib/task-workspace/managed-workspace"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

const KEY = "telegram:tg-1:42"

function imSession(id: string, updatedAt: number, key = KEY): ChatSession {
  return {
    id,
    title: id,
    kind: "direct",
    platformBinding: {
      platform: "telegram",
      adapterId: "tg-1",
      conversationKey: key,
      conversationRef: { platform: "telegram", adapterId: "tg-1" },
    },
    platformConversationKey: key,
    createdAt: 0,
    updatedAt,
  }
}

describe("findOriginSession", () => {
  const inProject = (id: string, updatedAt: number, projectId?: string) => ({
    ...imSession(id, updatedAt),
    ...(projectId ? { projectId } : {}),
  })
  const switchTo = (activeSessionId: string) =>
    getDb().conversationOverrides.put({
      id: "ov",
      conversationKey: KEY,
      sessionId: activeSessionId,
      activeSessionId,
      createdAt: 1,
      updatedAt: 1,
    } as never)

  it("stays in the chat the work was started from after a switch", async () => {
    await getDb().sessions.bulkPut([inProject("a", 1, "pa"), inProject("b", 9, "pb")])
    await switchTo("b")
    const origin = { sessionId: "a", projectId: "pa" }
    expect((await findOriginSession(KEY, origin))?.id).toBe("a")
    expect((await findOriginSession(KEY))?.id).toBe("b")
  })

  it("goes on in the current chat once its own is deleted, but not in another project", async () => {
    await getDb().sessions.bulkPut([inProject("b", 1, "pa"), inProject("c", 9, "pb")])
    await switchTo("b")
    const gone = { sessionId: "gone", projectId: "pa" as string | null }
    expect((await findOriginSession(KEY, gone))?.id).toBe("b")
    await switchTo("c")
    expect(await findOriginSession(KEY, gone)).toBeUndefined()
    expect(await findOriginSession(KEY, { ...gone, projectId: null })).toBeUndefined()
    // A card's project is not recorded, so the current chat takes it.
    expect((await findOriginSession(KEY, { sessionId: "gone" }))?.id).toBe("c")
  })

  it("does not follow a chat of another conversation", async () => {
    await getDb().sessions.bulkPut([
      imSession("mine", 1),
      imSession("theirs", 9, "telegram:tg-1:7"),
    ])
    expect((await findOriginSession(KEY, { sessionId: "theirs" }))?.id).toBe("mine")
  })
})

describe("findSessionByConversationKey after a switch", () => {
  it("is the chosen chat, not the one updated last", async () => {
    await getDb().sessions.bulkPut([imSession("chosen", 1), imSession("busier", 9)])
    expect((await findSessionByConversationKey(KEY))?.id).toBe("busier")
    await getDb().conversationOverrides.put({
      id: "ov",
      conversationKey: KEY,
      sessionId: "chosen",
      activeSessionId: "chosen",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    expect((await findSessionByConversationKey(KEY))?.id).toBe("chosen")
  })
})

function makeEvent(): NormalizedInboundEvent {
  return {
    platform: "telegram",
    adapterId: "tg-1",
    conversationKey: KEY,
    conversationRef: { platform: "telegram", adapterId: "tg-1" },
    conversationAddress: {
      conversationKey: KEY,
      platform: "telegram",
      adapterId: "tg-1",
      scopeKind: "private",
      containerId: "42",
    },
    kind: "message",
    messageId: "m1",
    sender: { remoteUserId: "u1", displayName: "Alice" },
    channel: { kind: "private", name: "Alice" },
    plainText: "hi",
    segments: [{ type: "text", text: "hi" }],
    raw: {},
  } as unknown as NormalizedInboundEvent
}

describe("session-bindings", () => {
  it("createPlatformSession sets platformConversationKey + binding", async () => {
    const session = await createPlatformSession(makeEvent(), "char_1")
    expect(session.platformConversationKey).toBe(KEY)
    expect(session.platformBinding?.conversationKey).toBe(KEY)
    expect(session.characterId).toBe("char_1")
    expect(session.platformBinding?.deliveryTarget?.sourceMessageId).toBe("m1")
    const stored = await getDb().sessions.get(session.id)
    expect(stored?.platformConversationKey).toBe(KEY)
    expect(stored?.programmaticCreator).toBe("connector")
  })

  it("records the chat's scope, and starts a group with memory off but a direct chat as the account has it", async () => {
    const direct = await createPlatformSession(makeEvent(), "char_1")
    expect(direct.platformBinding?.scopeKind).toBe("private")
    expect(direct).not.toHaveProperty("memoryUse")
    expect(direct).not.toHaveProperty("memoryLearn")

    const groupEvent = makeEvent()
    groupEvent.channel = { ...groupEvent.channel, kind: "group" }
    groupEvent.conversationAddress = { ...groupEvent.conversationAddress!, scopeKind: "group" }
    const group = await createPlatformSession(groupEvent, "char_1")
    expect(group.platformBinding?.scopeKind).toBe("group")
    expect(await getDb().sessions.get(group.id)).toMatchObject({
      memoryUse: false,
      memoryLearn: false,
    })
  })

  it("restamps the scope a later event reports", async () => {
    const session = await createPlatformSession(makeEvent(), "char_1")
    const next = makeEvent()
    next.channel = { ...next.channel, kind: "thread" }
    const refreshed = await refreshPlatformSessionBinding(session, next)
    expect(refreshed.platformBinding?.scopeKind).toBe("thread")
  })

  it("refreshes the delivery anchor on every later inbound message", async () => {
    const session = await createPlatformSession(makeEvent(), "char_1")
    const next = makeEvent()
    next.messageId = "m2"
    next.timestamp = 2_000
    next.conversationRef = {
      ...next.conversationRef,
      threadRootMessageId: "m2",
    }

    const refreshed = await refreshPlatformSessionBinding(session, next)
    expect(refreshed.platformBinding?.deliveryTarget?.sourceMessageId).toBe("m2")
    expect((await getDb().sessions.get(session.id))?.platformBinding?.conversationRef).toEqual(
      next.conversationRef
    )
  })

  it("findSessionByConversationKey returns the most-recently-updated match", async () => {
    await getDb().sessions.bulkAdd([imSession("s-old", 100), imSession("s-new", 200)])
    const found = await findSessionByConversationKey(KEY)
    expect(found?.id).toBe("s-new")
  })

  it("findSessionByConversationKey returns undefined when none bound", async () => {
    expect(await findSessionByConversationKey("nope:x:1")).toBeUndefined()
  })

  it("findSessionByConversationKey falls back to a legacy un-indexed row", async () => {
    // Legacy row: has platformBinding but no denormalized index column.
    await getDb().sessions.add({
      id: "s-legacy",
      title: "legacy",
      kind: "direct",
      platformBinding: {
        platform: "telegram",
        adapterId: "tg-1",
        conversationKey: KEY,
        conversationRef: { platform: "telegram", adapterId: "tg-1" },
      },
      createdAt: 0,
      updatedAt: 5,
    } as ChatSession)
    const found = await findSessionByConversationKey(KEY)
    expect(found?.id).toBe("s-legacy")
  })

  it("listSessionsByConversationKey returns all bound sessions newest-first", async () => {
    await getDb().sessions.bulkAdd([
      imSession("s-a", 100),
      imSession("s-b", 300),
      imSession("s-c", 200),
      imSession("other", 999, "telegram:tg-1:99"),
    ])
    const list = await listSessionsByConversationKey(KEY)
    expect(list.map((s) => s.id)).toEqual(["s-b", "s-c", "s-a"])
  })

  it("lists Lark chat sessions across thread keys including the legacy base key", async () => {
    const chatKey = "lark:lk-1:oc-1"
    await getDb().sessions.bulkAdd([
      imSession("legacy", 100, chatKey),
      imSession("thread-a-old", 200, `${chatKey}:om-a`),
      imSession("thread-a-new", 400, `${chatKey}:om-a`),
      imSession("thread-b", 300, `${chatKey}:om-b`),
      imSession("other-chat", 900, "lark:lk-1:oc-10:om-c"),
      imSession("other-adapter", 900, "lark:lk-2:oc-1:om-c"),
      imSession("other-platform", 900, "telegram:lk-1:oc-1:om-c"),
    ])

    for (const key of [chatKey, `${chatKey}:om-a`]) {
      expect((await listSessionsByConversationChat(key)).map((s) => s.id)).toEqual([
        "thread-a-new",
        "thread-b",
        "thread-a-old",
        "legacy",
      ])
    }
  })

  it("keeps chat enumeration exact-key scoped for other platforms", async () => {
    await getDb().sessions.bulkAdd([
      imSession("base", 100),
      imSession("thread", 200, `${KEY}:topic`),
    ])

    expect((await listSessionsByConversationChat(KEY)).map((s) => s.id)).toEqual(["base"])
    expect((await listSessionsByConversationChat(`${KEY}:topic`)).map((s) => s.id)).toEqual([
      "thread",
    ])
  })

  it("finds legacy unindexed Lark bindings when the chat index has no entries", async () => {
    const legacy = imSession("legacy", 100, "lark:lk-1:oc-1")
    delete legacy.platformConversationKey
    await getDb().sessions.add(legacy)

    expect((await listSessionsByConversationChat("lark:lk-1:oc-1:om-a"))[0]?.id).toBe("legacy")
    expect(await listSessionsByConversationChat("lark:lk-1:missing")).toEqual([])
  })

  it("keeps a legacy unindexed base session visible after indexed threads are created", async () => {
    const legacy = imSession("legacy", 100, "lark:lk-1:oc-1")
    delete legacy.platformConversationKey
    await getDb().sessions.bulkAdd([
      legacy,
      imSession("thread", 200, "lark:lk-1:oc-1:om-new"),
      imSession("other", 300, "lark:lk-1:oc-10:om-other"),
    ])

    expect(
      (await listSessionsByConversationChat("lark:lk-1:oc-1:om-new")).map((s) => s.id)
    ).toEqual(["thread", "legacy"])
  })

  it("findActiveSessionForConversation honors activeSessionId", async () => {
    await getDb().sessions.bulkAdd([imSession("s-a", 300), imSession("s-b", 100)])
    const active = await findActiveSessionForConversation(KEY, { activeSessionId: "s-b" })
    expect(active?.id).toBe("s-b")
  })

  it("findActiveSessionForConversation falls back to newest when activeSessionId stale", async () => {
    await getDb().sessions.bulkAdd([imSession("s-a", 300), imSession("s-b", 100)])
    const active = await findActiveSessionForConversation(KEY, { activeSessionId: "gone" })
    expect(active?.id).toBe("s-a")
  })

  it("findActiveSessionForConversation falls back to newest with no override", async () => {
    await getDb().sessions.bulkAdd([imSession("s-a", 100), imSession("s-b", 300)])
    const active = await findActiveSessionForConversation(KEY, undefined)
    expect(active?.id).toBe("s-b")
  })

  it("findActiveSessionForConversation returns undefined when nothing bound", async () => {
    expect(await findActiveSessionForConversation(KEY, undefined)).toBeUndefined()
  })

  it("only shares a private Lark thread session after an explicit same-chat switch", async () => {
    const first = larkPrivateEvent("om-a")
    const second = larkPrivateEvent("om-b")
    const selected = await createPlatformSession(first, undefined)

    expect(await findActiveSessionForConversation(second.conversationKey)).toBeUndefined()
    const switched = await findActiveSessionForConversation(second.conversationKey, {
      activeSessionId: selected.id,
    })
    expect(switched?.id).toBe(selected.id)

    const refreshed = await refreshPlatformSessionBinding(switched!, second)
    expect(refreshed.platformConversationKey).toBe(first.conversationKey)
    expect(refreshed.platformBinding?.conversationKey).toBe(first.conversationKey)
    expect(refreshed.platformBinding?.conversationRef.threadRootMessageId).toBe("om-b")
    expect(refreshed.platformBinding?.deliveryTarget?.address.conversationKey).toBe(
      second.conversationKey
    )
    expect(refreshed.platformBinding?.deliveryTarget?.sourceMessageId).toBe("om-b")
  })

  it("keeps one scratch identity for a Feishu thread and leaves a new thread unbound", async () => {
    const first = larkPrivateEvent("om-scratch-a")
    const session = await createPlatformSession(first, undefined)
    const executionContext = createManagedWorkspaceContext(
      session.id,
      1,
      "/host/scratch/first/primary",
      "project-default"
    )
    await getDb().sessions.update(session.id, { projectId: "project-default", executionContext })

    const reused = await findActiveSessionForConversation(first.conversationKey)
    expect(reused?.id).toBe(session.id)
    expect(reused?.executionContext?.workspaceBinding).toEqual(executionContext.workspaceBinding)
    const second = larkPrivateEvent("om-scratch-b")
    expect(await findActiveSessionForConversation(second.conversationKey)).toBeUndefined()
    const fresh = await createPlatformSession(second, undefined)
    expect(fresh.id).not.toBe(session.id)
    expect(fresh.projectId).toBeUndefined()
    expect(fresh.executionContext).toBeUndefined()
  })

  it("creates an unbound session for a /new rotation without copying the prior scratch", async () => {
    const event = larkPrivateEvent("om-scratch-rotate")
    const prior = await createPlatformSession(event, undefined)
    await getDb().sessions.update(prior.id, {
      projectId: "project-default",
      executionContext: createManagedWorkspaceContext(
        prior.id,
        1,
        "/host/scratch/prior/primary",
        "project-default"
      ),
    })

    // /new uses this factory and selects its returned id as activeSessionId.
    const rotated = await createPlatformSession({ ...event, plainText: "/new" }, undefined)
    const selected = await findActiveSessionForConversation(event.conversationKey, {
      activeSessionId: rotated.id,
    })
    expect(selected?.id).toBe(rotated.id)
    expect(rotated.id).not.toBe(prior.id)
    expect(rotated.projectId).toBeUndefined()
    expect(rotated.executionContext).toBeUndefined()
    expect((await getDb().sessions.get(prior.id))?.executionContext?.workspaceBinding).toEqual({
      kind: "managed",
      workspaceId: `managed-workspace:${prior.id}`,
    })
  })

  it("allows a refreshed legacy base session to be selected from a private thread", async () => {
    const legacyKey = "lark:lk-1:oc-1"
    const legacy = imSession("legacy", 100, legacyKey)
    legacy.platformBinding = {
      platform: "lark",
      adapterId: "lk-1",
      conversationKey: legacyKey,
      conversationRef: { platform: "lark", adapterId: "lk-1", channelId: "oc-1" },
    }
    await getDb().sessions.add(legacy)
    const next = larkPrivateEvent("om-new")
    await refreshPlatformSessionBinding(legacy, next)

    const active = await findActiveSessionForConversation(next.conversationKey, {
      activeSessionId: legacy.id,
    })
    expect(active?.id).toBe(legacy.id)
    expect(active?.platformBinding?.conversationKey).toBe(legacyKey)
  })

  it.each(["lark:lk-1:oc-10:om-b", "lark:lk-2:oc-1:om-b", "telegram:lk-1:oc-1:om-b", "invalid"])(
    "does not honor a private thread override from another scope: %s",
    async (key) => {
      const selected = await createPlatformSession(larkPrivateEvent("om-a"), undefined)
      await getDb().sessions.add(imSession("local", 100, key))

      expect(
        (await findActiveSessionForConversation(key, { activeSessionId: selected.id }))?.id
      ).toBe("local")
    }
  )

  it("does not select a sibling group thread via a private-thread override", async () => {
    const group = larkPrivateEvent("om-a")
    group.channel.kind = "thread"
    group.conversationRef.channelKind = "group"
    group.conversationAddress!.scopeKind = "thread"
    const selected = await createPlatformSession(group, undefined)

    expect(
      await findActiveSessionForConversation("lark:lk-1:oc-1:om-b", {
        activeSessionId: selected.id,
      })
    ).toBeUndefined()
  })
})

function larkPrivateEvent(rootId: string): NormalizedInboundEvent {
  const conversationKey = `lark:lk-1:oc-1:${rootId}`
  return {
    ...makeEvent(),
    platform: "lark",
    adapterId: "lk-1",
    conversationKey,
    messageId: rootId,
    conversationRef: {
      platform: "lark",
      adapterId: "lk-1",
      channelId: "oc-1",
      channelKind: "private",
      threadTs: rootId,
      threadRootMessageId: rootId,
    },
    conversationAddress: {
      conversationKey,
      platform: "lark",
      adapterId: "lk-1",
      scopeKind: "private",
      containerId: "oc-1",
      topicId: rootId,
    },
    channel: { id: conversationKey, kind: "private", platformChannelId: "oc-1" },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// listSiblingConversations (W5 multi-bot same-group collaboration)
// ─────────────────────────────────────────────────────────────────────────────

describe("listSiblingConversations", () => {
  it("returns conversations bound to the same remote chat via OTHER adapters", async () => {
    await getDb().sessions.bulkAdd([
      imSession("s-own", 100, "telegram:tg-1:42"),
      imSession("s-sib", 200, "telegram:tg-2:42"),
    ])
    const siblings = await listSiblingConversations(KEY)
    expect(siblings).toEqual([
      { adapterId: "tg-2", conversationKey: "telegram:tg-2:42", sessionId: "s-sib" },
    ])
  })

  it("excludes the origin's own adapter, other chats, and other platforms", async () => {
    await getDb().sessions.bulkAdd([
      imSession("s-own", 100, "telegram:tg-1:42"), // own adapter → excluded
      imSession("s-other-chat", 100, "telegram:tg-2:99"), // different remote chat
      imSession("s-other-platform", 100, "lark:tg-2:42"), // different platform
    ])
    expect(await listSiblingConversations(KEY)).toEqual([])
  })

  it("excludes thread-scoped (4-part) sibling keys", async () => {
    await getDb().sessions.bulkAdd([imSession("s-thread", 100, "telegram:tg-2:42:thread-7")])
    expect(await listSiblingConversations(KEY)).toEqual([])
  })

  it("dedupes multiple sessions per sibling conversation, keeping the newest", async () => {
    await getDb().sessions.bulkAdd([
      imSession("s-old", 100, "telegram:tg-2:42"),
      imSession("s-new", 300, "telegram:tg-2:42"),
      imSession("s-third-bot", 200, "telegram:tg-3:42"),
    ])
    const siblings = await listSiblingConversations(KEY)
    expect(siblings).toHaveLength(2)
    expect(siblings.find((s) => s.adapterId === "tg-2")?.sessionId).toBe("s-new")
    expect(siblings.find((s) => s.adapterId === "tg-3")?.sessionId).toBe("s-third-bot")
  })

  it("ignores sessions with unparseable keys and returns [] for an invalid origin", async () => {
    await getDb().sessions.add({
      ...imSession("s-bad", 100),
      platformConversationKey: "garbage",
    } as ChatSession)
    expect(await listSiblingConversations(KEY)).toEqual([])
    expect(await listSiblingConversations("not-a-key")).toEqual([])
  })
})

describe("resolveConversationLinkSession", () => {
  it("honors the remote active session instead of choosing the newest", async () => {
    const db = getDb()
    await db.sessions.bulkAdd([imSession("old", 1), imSession("new", 2)])
    await db.conversationOverrides.add({
      id: "o",
      conversationKey: KEY,
      sessionId: "old",
      activeSessionId: "old",
      createdAt: 1,
      updatedAt: 1,
    })
    expect((await resolveConversationLinkSession(KEY))?.id).toBe("old")
  })
  it("opens an explicit historical session and rejects another conversation", async () => {
    await getDb().sessions.bulkAdd([
      imSession("old", 1),
      imSession("new", 2),
      imSession("other", 3, "telegram:tg-1:99"),
    ])
    expect((await resolveConversationLinkSession(KEY, { sessionId: "old" }))?.id).toBe("old")
    expect(await resolveConversationLinkSession(KEY, { sessionId: "other" })).toBeUndefined()
  })
  it("resolves a message to its owner and rejects contradictory explicit targets", async () => {
    await getDb().sessions.bulkAdd([imSession("old", 1), imSession("new", 2)])
    await getDb().messages.add({ id: "m", sessionId: "old", role: "user", parts: [], createdAt: 1 })
    expect((await resolveConversationLinkSession(KEY, { messageId: "m" }))?.id).toBe("old")
    expect(
      (await resolveConversationLinkSession(KEY, { sessionId: "old", messageId: "m" }))?.id
    ).toBe("old")
    expect(
      await resolveConversationLinkSession(KEY, { sessionId: "new", messageId: "m" })
    ).toBeUndefined()
    expect(
      await resolveConversationLinkSession("telegram:tg-1:99", { messageId: "m" })
    ).toBeUndefined()
  })
  it.each([
    ["a deleted message, its session", { sessionId: "old", messageId: "gone" }, "old"],
    ["a deleted message alone, the current session", { messageId: "gone" }, "new"],
    ["a deleted session, the current one", { sessionId: "gone" }, "new"],
    ["both deleted, the current one", { sessionId: "gone", messageId: "gone" }, "new"],
  ])("opens for %s, once nothing more can arrive (E10)", async (_label, target, opens) => {
    await getDb().sessions.bulkAdd([imSession("old", 1), imSession("new", 2)])
    expect((await resolveConversationLinkSession(KEY, target))?.id).toBe(opens)
    expect(await resolveConversationLinkSession(KEY, target, { complete: false })).toBeUndefined()
  })
})

describe("legacy conversation list state", () => {
  it("locks nothing at a start with nothing to move", async () => {
    const db = getDb()
    await db.sessions.bulkAdd([
      imSession("read", 2),
      { ...imSession("desktop", 1), platformBinding: undefined },
    ])
    await db.sessionState.add({ sessionId: "read", lastReadAt: 1, unreadCount: 0, updatedAt: 1 })
    await db.conversationOverrides.add({
      id: "o",
      conversationKey: KEY,
      sessionId: "read",
      createdAt: 1,
      updatedAt: 3,
      lastReadAt: 1,
    })
    const transaction = jest.spyOn(db, "transaction")
    try {
      await migrateLegacyConversationListState()
      // The conversation being opened would wait behind a write over these tables.
      expect(transaction.mock.calls.filter(([mode]) => String(mode).startsWith("rw"))).toEqual([])
    } finally {
      transaction.mockRestore()
    }
  })

  it("preserves old Inbox preferences once and never resurrects a canonical clear", async () => {
    const db = getDb()
    await db.sessions.add(imSession("s", 2))
    await db.conversationOverrides.add({
      id: "o",
      conversationKey: KEY,
      sessionId: "s",
      createdAt: 1,
      updatedAt: 3,
      pinned: true,
      archived: true,
      lastReadAt: 1,
    })
    await db.messages.add({
      id: "legacy-in",
      sessionId: "s",
      role: "user",
      parts: [],
      createdAt: 2,
      metadata: {
        platformMessage: {
          platform: "telegram",
          adapterId: "tg-1",
          conversationKey: KEY,
          messageId: "remote",
          sender: { remoteUserId: "human" },
        },
      },
    } as never)
    await migrateLegacyConversationListState()
    expect(await db.sessions.get("s")).toMatchObject({ pinned: true, archivedAt: 3 })
    expect(await db.sessionState.get("s")).toMatchObject({ lastReadAt: 1, unreadCount: 1 })
    expect(await db.conversationOverrides.get("o")).not.toHaveProperty("pinned")
    await db.sessions
      .where("id")
      .equals("s")
      .modify((session) => {
        session.pinned = false
        delete session.archivedAt
      })
    await db.sessionState.update("s", { unreadCount: 0, lastReadAt: 4 })
    await migrateLegacyConversationListState()
    expect(await db.sessions.get("s")).toMatchObject({ pinned: false })
    expect(await db.sessions.get("s")).not.toHaveProperty("archivedAt")
    expect(await db.sessionState.get("s")).toMatchObject({ unreadCount: 0, lastReadAt: 4 })
  })
  it("preserves existing canonical false and explicit mutation scopes", async () => {
    const db = getDb()
    await db.sessions.bulkAdd([{ ...imSession("s", 2), pinned: false }, imSession("other", 1)])
    await db.conversationOverrides.add({
      id: "o",
      conversationKey: KEY,
      sessionId: "s",
      createdAt: 1,
      updatedAt: 3,
      pinned: true,
    })
    await migrateLegacyConversationListState()
    expect((await db.sessions.get("s"))?.pinned).toBe(false)
    await db.conversationOverrides.update("o", { pinned: false, archived: true })
    await migrateLegacyConversationListState({
      conversationKey: KEY,
      sessionId: "s",
      overwrite: true,
    })
    expect(await db.sessions.get("s")).toMatchObject({
      pinned: false,
      archivedAt: expect.any(Number),
    })
    expect(await db.sessions.get("other")).not.toHaveProperty("archivedAt")
  })
})

it("initializes real inbound unread for a legacy IM session without any override", async () => {
  const db = getDb()
  await db.sessions.add(imSession("no-override", 1))
  await db.messages.bulkAdd([
    {
      id: "remote",
      sessionId: "no-override",
      role: "user",
      createdAt: 2,
      parts: [],
      metadata: { platformMessage: { messageId: "remote" } },
    },
    { id: "local", sessionId: "no-override", role: "user", createdAt: 2, parts: [] },
    { id: "assistant", sessionId: "no-override", role: "assistant", createdAt: 2, parts: [] },
  ] as never[])
  await migrateLegacyConversationListState()
  expect(await db.sessionState.get("no-override")).toMatchObject({ unreadCount: 1 })
})

// Bot bindings supply tool authority, never connector routing ownership.
it.each([true, false])("ignores caller-owned topic sessions (indexed=%s)", async (indexed) => {
  const connector = imSession("connector", 1)
  const bot = {
    ...imSession("bot", 100),
    agentTurnOwner: { kind: "bot" as const, id: "b", key: "installation:topic" },
  }
  if (!indexed) {
    delete connector.platformConversationKey
    delete bot.platformConversationKey
  }
  await getDb().sessions.bulkPut([connector, bot])
  expect((await findSessionByConversationKey(KEY))?.id).toBe("connector")
  expect((await listSessionsByConversationKey(KEY)).map((s) => s.id)).toEqual(["connector"])
  expect((await findActiveSessionForConversation(KEY, { activeSessionId: "bot" }))?.id).toBe(
    "connector"
  )
  expect(await resolveConversationLinkSession(KEY, { sessionId: "bot" })).toBeUndefined()
})

it("does not adopt a Bot-only binding through the index or a private Lark override", async () => {
  const key = "lark:lark-1:chat:topic"
  const bot = imSession("bot", 100, key)
  bot.agentTurnOwner = { kind: "bot", id: "b" }
  bot.platformBinding = {
    ...bot.platformBinding!,
    platform: "lark",
    adapterId: "lark-1",
    conversationRef: { platform: "lark", adapterId: "lark-1", channelKind: "private" },
  }
  await getDb().sessions.put(bot)
  expect(await findSessionByConversationKey(key)).toBeUndefined()
  expect(await listSessionsByConversationChat("lark:lark-1:chat")).toEqual([])
  expect(
    await findActiveSessionForConversation("lark:lark-1:chat:other", { activeSessionId: "bot" })
  ).toBeUndefined()
  expect(await listSiblingConversations("lark:other:chat")).toEqual([])
})

describe("cross-channel continuation helpers (F8)", () => {
  it("lists Desktop and IM sessions with active Goal status and rebinds a Desktop session to a private DM", async () => {
    const db = getDb()
    const desktopSession: ChatSession = {
      id: "desk-session-1",
      title: "Q4 Architecture Review",
      kind: "direct",
      createdAt: 100,
      updatedAt: 500,
    }
    const otherImSession = imSession("im-session-2", 300, "discord:dc-1:chan-9")
    otherImSession.platformBinding = {
      platform: "discord",
      adapterId: "dc-1",
      conversationKey: "discord:dc-1:chan-9",
      conversationRef: { platform: "discord", adapterId: "dc-1" },
    }
    await db.sessions.bulkPut([desktopSession, otherImSession])
    await db.chatGoals.put({
      id: "goal-1",
      sessionId: "desk-session-1",
      objective: "Finish Q4 review",
      status: "running",
      createdAt: 200,
      updatedAt: 500,
    } as never)

    const listed = await listCrossChannelContinuableSessions(10)
    expect(listed.map((e) => e.session.id)).toEqual(["desk-session-1", "im-session-2"])
    expect(listed[0]).toMatchObject({
      originKind: "desktop",
      originLabel: "Desktop",
      continuityState: "goal:running",
    })
    expect(listed[1]).toMatchObject({
      originKind: "im",
      originLabel: "discord",
    })

    const dmEvent = makeEvent()
    const rebound = await rebindConversationToSession(dmEvent, desktopSession)
    expect(rebound.platformConversationKey).toBe(KEY)
    expect(rebound.platformBinding?.conversationKey).toBe(KEY)

    // Subsequent turns on KEY now resolve `desk-session-1` as the active session!
    const active = await findActiveSessionForConversation(KEY, {
      activeSessionId: "desk-session-1",
    })
    expect(active?.id).toBe("desk-session-1")
  })

  it("never rebinds a conversation in a lightweight SSH workspace to an IM conversation", async () => {
    const db = getDb()
    const remote: ChatSession = {
      id: "ssh-session-1",
      title: "srv app",
      kind: "direct",
      createdAt: 100,
      updatedAt: 500,
      executionContext: {
        location: "local",
        workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
        projectId: "",
        projectRoot: "",
        taskWorkspace: { taskId: "task-workspace:1", workspaceKey: "ssh:ssh-1:/srv/app" },
      },
    }
    await db.sessions.put(remote)
    await expect(rebindConversationToSession(makeEvent(), remote)).rejects.toBeInstanceOf(
      SshWorkspaceChannelRefusal
    )
    const stored = await db.sessions.get("ssh-session-1")
    expect(stored?.platformBinding).toBeUndefined()
    expect(stored?.platformConversationKey).toBeUndefined()
  })
})
