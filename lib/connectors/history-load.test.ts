/** @jest-environment jsdom */

import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import type { StoredMessage } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { isReadBackMessage } from "@/lib/db/inbound-stored-parts"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getBus } from "./bus"
import {
  dismissMissedMessages,
  HISTORY_PAGE_MAX,
  loadEarlierMessages,
  loadMissedMessages,
  readConversationHistoryState,
  STRETCH_READ_MAX,
} from "./history-load"
import { HistoryUnsupportedError } from "./history-support"

const KEY = "lark:bot:room"
const SCOPE = { conversationKey: KEY, adapterId: "bot" }
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.UTC(2026, 11, 29, 12)
const restore = setupDbTestFixture({ seeded: false })

const TARGET = {
  address: {
    conversationKey: KEY,
    platform: "lark",
    adapterId: "bot",
    scopeKind: "group",
    containerId: "room",
  },
  conversationRef: { platform: "lark", adapterId: "bot", channelId: "room" },
  refreshedAt: 1,
}

let platform: PlatformKind
let running: Partial<PlatformAdapter>[]

beforeEach(async () => {
  await restore()
  jest.useFakeTimers({ doNotFake: ["setTimeout", "setImmediate", "queueMicrotask"], now: NOW })
  platform = "lark"
  running = []
  jest
    .spyOn(getBus(), "listAdapters")
    .mockImplementation(() => running as unknown as PlatformAdapter[])
  await openChat("chat", 10)
  await getDb().connectorConversationStates.put({
    conversationKey: KEY,
    adapterId: "bot",
    deliveryTarget: TARGET,
    createdAt: 1,
    updatedAt: 1,
  } as never)
  await install("lark")
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

async function openChat(id: string, updatedAt: number, key = KEY, adapterId = "bot") {
  await getDb().sessions.put({
    id,
    title: id,
    createdAt: 1,
    updatedAt,
    platformConversationKey: key,
    platformBinding: {
      adapterId,
      platform: "lark",
      conversationKey: key,
      conversationRef: TARGET.conversationRef,
    },
  } as never)
}

async function install(type: PlatformKind, implMetadata?: object) {
  platform = type
  await getDb().adapterInstances.put({
    id: "bot",
    type,
    displayName: "Bot",
    enabled: true,
    settings: {},
    ...(implMetadata ? { implMetadata } : {}),
  } as never)
}

function event(
  messageId: string,
  timestamp: number,
  extra: Partial<NormalizedInboundEvent> = {}
): NormalizedInboundEvent {
  return {
    platform,
    adapterId: "bot",
    selfId: "self",
    messageId,
    kind: "create",
    conversationRef: TARGET.conversationRef,
    conversationKey: KEY,
    sender: { id: "u", platform, adapterId: "bot", remoteUserId: "u" },
    channel: { id: "room", kind: "group" },
    segments: [{ type: "text", text: messageId }],
    plainText: messageId,
    mentions: { selfMentioned: false, users: [] },
    timestamp,
    raw: {},
    ...extra,
  } as unknown as NormalizedInboundEvent
}

async function show(id: string, at: number, sessionId = "chat", platformMessage: object = {}) {
  await getDb().messages.put({
    id: `row-${id}`,
    role: "user",
    sessionId,
    parts: [{ type: "text", text: id }],
    platformMessageId: id,
    platformConversationKey: KEY,
    metadata: {
      platformMessage: {
        messageId: id,
        platform: "lark",
        adapterId: "bot",
        conversationKey: KEY,
        ...platformMessage,
      },
    },
    createdAt: at,
  } as never)
}

const DECLARED = { meta: { capabilities: ["send.text", "history.fetch"] } }

function paged(fetchHistoryPage: jest.Mock) {
  running = [{ id: "bot", ...DECLARED, fetchHistoryPage } as unknown as PlatformAdapter]
  return fetchHistoryPage
}

function walking(
  events: () => Iterable<NormalizedInboundEvent>,
  historyCursorKind?: PlatformAdapter["historyCursorKind"]
) {
  const asked: unknown[] = []
  running = [
    {
      id: "bot",
      ...DECLARED,
      historyCursorKind,
      async *fetchHistory(_key: string, options: unknown) {
        asked.push(options)
        yield* events()
      },
    } as unknown as PlatformAdapter,
  ]
  return asked
}

const offline = (from: number, to: number) =>
  getDb().connectorAudit.add({
    id: crypto.randomUUID(),
    adapterId: "bot",
    kind: "adapter.offline",
    at: to,
    fields: { from, to },
  } as never)

const rows = async (sessionId = "chat"): Promise<StoredMessage[]> =>
  getDb().messages.where("sessionId").equals(sessionId).sortBy("createdAt")
const shownIds = async (sessionId?: string) =>
  (await rows(sessionId)).map(({ platformMessageId }) => platformMessageId)

describe("loadEarlierMessages", () => {
  it("shows what is before the oldest message, at its own time and without an answer due", async () => {
    await show("old", 100 * MINUTE)
    await getDb().sessionState.put({ sessionId: "chat", unreadCount: 0 } as never)
    const fetch = paged(jest.fn().mockResolvedValue({ events: [event("older", 50 * MINUTE)] }))

    expect(await loadEarlierMessages(SCOPE)).toEqual({ status: "loaded", inserted: 1, more: false })

    expect(fetch).toHaveBeenCalledWith(
      TARGET,
      { kind: "timestamp", beforeTimestamp: 100 * MINUTE },
      { max: HISTORY_PAGE_MAX }
    )
    const [older] = await rows()
    expect(older).toMatchObject({ platformMessageId: "older", createdAt: 50 * MINUTE })
    expect(isReadBackMessage(older)).toBe(true)
    expect((await getDb().sessions.get("chat"))?.updatedAt).toBe(10)
    expect((await getDb().sessionState.get("chat"))?.unreadCount ?? 0).toBe(0)
    expect(await getDb().connectorInboundJobs.count()).toBe(0)
  })

  it("goes on where a request that brought nothing stopped", async () => {
    await show("old", 100)
    let page = 0
    const fetch = paged(
      jest.fn(async () => ({
        events: [],
        nextCursor: { kind: "timestamp", beforeTimestamp: 100, pageToken: `p${++page}` },
      }))
    )
    const first = await loadEarlierMessages(SCOPE)
    expect(first).toMatchObject({ status: "loaded", inserted: 0, more: true })
    expect(fetch).toHaveBeenCalledTimes(20)

    fetch.mockClear()
    fetch.mockResolvedValueOnce({ events: [] } as never)
    const second = await loadEarlierMessages(SCOPE, (first as { resume: string }).resume)
    expect(fetch.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { kind: "timestamp", beforeTimestamp: 100, pageToken: "p20" },
    ])
    expect(second).toEqual({ status: "loaded", inserted: 0, more: false })
  })

  it.each(["not json", JSON.stringify({ oldestAt: 100, cursor: { pageToken: "gone" } })])(
    "starts at the oldest message when the resume point no longer fits (%s)",
    async (resume) => {
      await show("newer", 200)
      const fetch = paged(jest.fn().mockResolvedValue({ events: [] }))
      await loadEarlierMessages(SCOPE, resume)
      expect(fetch.mock.calls[0][1]).toEqual({ kind: "timestamp", beforeTimestamp: 200 })
    }
  )

  it("asks by time or by message id, as the platform does, and leaves out what is shown", async () => {
    await show("old", 100)
    const byTime = walking(() => [event("old", 100), event("m1", 50)], "timestamp")
    expect(await loadEarlierMessages(SCOPE)).toMatchObject({ inserted: 1, more: true })
    expect(byTime).toEqual([{ before: "100", max: HISTORY_PAGE_MAX }])

    const byId = walking(() => [event("m0", 20)])
    expect(await loadEarlierMessages(SCOPE)).toMatchObject({ inserted: 1, more: true })
    expect(byId).toEqual([{ before: "m1", max: HISTORY_PAGE_MAX }])
    expect(await shownIds()).toEqual(["m0", "m1", "old"])
  })

  it("never names a slash command, which the platform has no message for", async () => {
    await show("trigger", 50, "chat", { canReplyToMessage: false })
    const nothing = walking(() => [])
    await loadEarlierMessages(SCOPE)
    expect(nothing).toEqual([{ before: undefined, max: HISTORY_PAGE_MAX }])

    await show("real", 100)
    const asked = walking(() => [event("m1", 40)])
    expect(await loadEarlierMessages(SCOPE)).toMatchObject({ inserted: 1 })
    expect(asked).toEqual([{ before: "real", max: HISTORY_PAGE_MAX }])
  })

  it("keeps out other conversations, edits and recalls", async () => {
    walking(() => [
      event("foreign", 1, { conversationKey: "lark:bot:other" }),
      event("edit", 2, { kind: "edit" }),
      event("recall", 3, { kind: "delete" }),
      event("kept", 4),
    ])
    expect(await loadEarlierMessages(SCOPE)).toMatchObject({ inserted: 1 })
    expect(await shownIds()).toEqual(["kept"])
  })

  it("says which other chat of this conversation already shows a message", async () => {
    await openChat("earlier-chat", 5)
    await show("there", 40, "earlier-chat")
    paged(jest.fn().mockResolvedValue({ events: [event("there", 40), event("new", 50)] }))
    expect(await loadEarlierMessages({ ...SCOPE, sessionId: "chat" })).toEqual({
      status: "loaded",
      inserted: 1,
      more: false,
      elsewhere: { count: 1, sessionId: "earlier-chat" },
    })
    expect(await shownIds("earlier-chat")).toEqual(["there"])
  })

  it("answers with what it has once its time is up", async () => {
    await show("old", 1_000)
    let at = 900
    const fetch = paged(
      jest.fn(async () => {
        jest.setSystemTime(Date.now() + 15_000)
        return {
          events: [event(`m${at}`, --at)],
          nextCursor: { kind: "timestamp", beforeTimestamp: 1_000, pageToken: `p${at}` },
        }
      })
    )
    const outcome = await loadEarlierMessages({ ...SCOPE, until: NOW + 20_000 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(outcome).toMatchObject({ status: "loaded", inserted: 2, more: true })
  })

  describe("says why nothing could be asked", () => {
    const reasonOf = async (scope = SCOPE) => {
      const outcome = await loadEarlierMessages(scope)
      return outcome.status === "unavailable" ? outcome.reason : outcome.status
    }

    it("not_running", async () => {
      expect(await reasonOf()).toBe("not_running")
    })

    it("unsupported, by the platform", async () => {
      await install("telegram")
      running = [{ id: "bot", meta: { capabilities: ["send.text"] } } as unknown as PlatformAdapter]
      expect(await reasonOf()).toBe("unsupported")
    })

    it("unsupported, by the server behind the bot", async () => {
      await install("onebot", { protocol: "v12", features: [] })
      walking(() => [])
      expect(await reasonOf()).toBe("unsupported")
    })

    it("unsupported, found out by asking", async () => {
      walking(() => {
        throw new HistoryUnsupportedError("no such action")
      })
      expect(await reasonOf()).toBe("unsupported")
    })

    it("no_target", async () => {
      await getDb().connectorConversationStates.clear()
      paged(jest.fn())
      expect(await reasonOf()).toBe("no_target")
    })

    it("no_session: another conversation's or another bot's chat is never filled", async () => {
      const fetch = paged(jest.fn())
      await openChat("foreign", 20, "lark:bot:other")
      await openChat("foreign-bot", 20, KEY, "bot-2")
      for (const sessionId of ["gone", "foreign", "foreign-bot"])
        expect(await reasonOf({ ...SCOPE, sessionId } as never)).toBe("no_session")
      expect(fetch).not.toHaveBeenCalled()
    })

    it("failed, with the platform's words in the log", async () => {
      paged(jest.fn().mockRejectedValue(new Error("rate limited")))
      expect(await reasonOf()).toBe("failed")
      expect(await getDb().connectorAudit.toArray()).toEqual([
        expect.objectContaining({
          kind: "adapter.error",
          reason: "history_read_failed",
          message: "rate limited",
        }),
      ])
    })
  })
})

describe("what a conversation missed", () => {
  const FROM = NOW - 3 * HOUR
  const TO = NOW - HOUR
  const gap = async () => (await readConversationHistoryState(SCOPE, NOW))?.gap

  it("is nothing while the bot was never offline", async () => {
    paged(jest.fn())
    expect(await readConversationHistoryState(SCOPE, NOW)).toEqual({ missed: "caught_up" })
    expect(await readConversationHistoryState({ ...SCOPE, conversationKey: "other" }, NOW)).toBe(
      null
    )
  })

  it("covers every stretch not read back yet, for three days", async () => {
    walking(() => [])
    await offline(FROM, FROM + HOUR)
    await offline(TO - 10 * MINUTE, TO)
    await offline(NOW - 100 * HOUR, NOW - 90 * HOUR)
    expect(await gap()).toEqual({ from: FROM, to: TO, state: "open" })
    expect((await readConversationHistoryState(SCOPE, NOW))?.missed).toBe("readable")
  })

  it("leaves out time before the conversation was known here", async () => {
    walking(() => [])
    await offline(FROM, TO)
    await getDb().connectorConversationStates.update(KEY, { createdAt: TO + 1 })
    expect(await gap()).toBeUndefined()
  })

  it("leaves out what the platform sends by itself", async () => {
    await install("telegram")
    await offline(FROM, TO)
    expect(await gap()).toBeUndefined()
    // Telegram keeps updates for a day: what is older than that is gone.
    await offline(NOW - 40 * HOUR, NOW - 2 * HOUR)
    expect(await readConversationHistoryState(SCOPE, NOW)).toEqual({
      missed: "resent",
      gap: { from: NOW - 40 * HOUR, to: NOW - 26 * HOUR, state: "open" },
    })
    await install("wechat-personal")
    expect(await gap()).toBeUndefined()
  })

  it("says whether the Host is reading it, or could not", async () => {
    paged(jest.fn())
    await offline(FROM, TO)
    const catching = jest.spyOn(getBus(), "isCatchingUp").mockReturnValue(true)
    expect((await gap())?.state).toBe("reading")
    catching.mockReturnValue(false)
    await getDb().connectorConversationStates.update(KEY, {
      historyRead: { through: 0, failed: true },
    })
    expect((await gap())?.state).toBe("failed")
  })

  it("is gone once dismissed, until the bot goes offline again", async () => {
    walking(() => [])
    await offline(FROM, TO)
    await dismissMissedMessages(SCOPE)
    expect(await gap()).toBeUndefined()
    await offline(NOW + HOUR, NOW + 2 * HOUR)
    expect((await readConversationHistoryState(SCOPE, NOW + 2 * HOUR))?.gap?.from).toBe(NOW + HOUR)
  })

  it("reads forward from both ends where the platform takes them", async () => {
    await offline(FROM, TO)
    const fetch = paged(
      jest
        .fn()
        .mockResolvedValueOnce({
          events: [event("a", FROM + MINUTE)],
          nextCursor: { kind: "timestamp", afterTimestamp: FROM, pageToken: "2" },
        })
        .mockResolvedValueOnce({ events: [event("b", TO - MINUTE)] })
    )
    expect(await loadMissedMessages(SCOPE)).toEqual({ status: "loaded", inserted: 2, more: false })
    expect(fetch.mock.calls[0][1]).toEqual({
      kind: "timestamp",
      afterTimestamp: FROM,
      beforeTimestamp: TO,
    })
    expect(await shownIds()).toEqual(["a", "b"])
    expect(await gap()).toBeUndefined()
    expect(
      (await getDb().connectorAudit.toArray()).find(({ kind }) => kind === "adapter.history_read")
    ).toMatchObject({ fields: { by: "person", from: FROM, to: TO, shown: 2 } })
  })

  it("walks back from the first message after the stretch elsewhere", async () => {
    await show("trigger", TO + 1, "chat", { canReplyToMessage: false })
    await show("after", TO + MINUTE)
    await offline(FROM, TO)
    const asked = walking(() => [
      event("in-2", TO - MINUTE),
      event("in-1", FROM + MINUTE),
      event("before", FROM - MINUTE),
    ])
    expect(await loadMissedMessages(SCOPE)).toMatchObject({ inserted: 2, more: false })
    expect(asked).toEqual([{ before: "after", max: STRETCH_READ_MAX }])
    expect(await shownIds()).toEqual(["in-1", "in-2", "trigger", "after"])
    expect(await gap()).toBeUndefined()
  })

  it("keeps what it did not reach, and asks for exactly that next", async () => {
    await offline(FROM, TO)
    const fetch = paged(
      jest.fn(async () => {
        jest.setSystemTime(Date.now() + 15_000)
        return {
          events: [event("a", FROM + 30 * MINUTE)],
          nextCursor: { kind: "timestamp", afterTimestamp: FROM, pageToken: "2" },
        }
      })
    )
    expect(await loadMissedMessages({ ...SCOPE, until: NOW + 10_000 })).toMatchObject({
      inserted: 1,
      more: true,
    })
    expect(await gap()).toEqual({ from: FROM + 30 * MINUTE, to: TO, state: "open" })

    fetch.mockResolvedValue({ events: [event("b", TO - MINUTE)] } as never)
    expect(await loadMissedMessages(SCOPE)).toMatchObject({ inserted: 1, more: false })
    expect((fetch.mock.lastCall as unknown[])[1]).toMatchObject({
      afterTimestamp: FROM + 30 * MINUTE,
    })
    expect(await gap()).toBeUndefined()
  })

  it("stays open when reading failed", async () => {
    await offline(FROM, TO)
    paged(jest.fn().mockRejectedValue(new Error("down")))
    expect(await loadMissedMessages(SCOPE)).toEqual({ status: "failed" })
    expect(await gap()).toEqual({ from: FROM, to: TO, state: "failed" })
  })

  it("asks the platform nothing when nothing is missing", async () => {
    const fetch = paged(jest.fn())
    expect(await loadMissedMessages(SCOPE)).toEqual({ status: "loaded", inserted: 0, more: false })
    expect(fetch).not.toHaveBeenCalled()
  })
})
