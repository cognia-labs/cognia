/**
 * @jest-environment jsdom
 *
 * `loadEarlierMessages` against the real Lark and Slack adapters and the real
 * message store, with the platforms simulated at the HTTP boundary.
 */

import { invoke } from "@tauri-apps/api/core"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { getBus } from "@/lib/connectors/bus"
import { createLarkAdapter } from "@/lib/connectors/adapters/lark"
import { createSlackAdapter } from "@/lib/connectors/adapters/slack"
import { loadEarlierMessages, type HistoryLoadOutcome } from "./history-load"

jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: jest.fn(() => true),
}))
jest.mock("@/lib/auth-providers/feishu/auth", () => ({
  ...jest.requireActual("@/lib/auth-providers/feishu/auth"),
  getTenantToken: jest.fn(async () => "fixture"),
}))

const restore = setupDbTestFixture({ seeded: false })
const EPOCH = 1_714_900_000_000
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i)

beforeEach(() => restore())
afterEach(() => jest.restoreAllMocks())

/** Bind a session holding `stored` and return a driver reporting what each request added. */
async function openSession(
  platform: "lark" | "slack",
  key: string,
  target: { containerId: string; topicId?: string },
  stored: Array<{ id: string; at: number }>
) {
  const adapterId = `${platform}-1`
  const conversationRef = { platform, adapterId, channelId: target.containerId }
  const db = getDb()
  await db.adapterInstances.put({
    id: adapterId,
    type: platform,
    displayName: "Fixture",
    enabled: true,
    settings: {},
  } as never)
  await db.sessions.put({
    id: "sid",
    title: "sample",
    createdAt: 1,
    updatedAt: 1,
    platformConversationKey: key,
    platformBinding: { adapterId, platform, conversationKey: key, conversationRef },
  } as never)
  await db.connectorConversationStates.put({
    conversationKey: key,
    adapterId,
    deliveryTarget: {
      address: {
        conversationKey: key,
        platform,
        adapterId,
        scopeKind: target.topicId ? "thread" : "group",
        ...target,
      },
      conversationRef,
      refreshedAt: 1,
    },
  } as never)
  await db.messages.bulkPut(
    stored.map(({ id, at }) => ({
      id: `row-${id}`,
      role: "user",
      sessionId: "sid",
      platformMessageId: id,
      platformConversationKey: key,
      metadata: { platformMessage: { messageId: id, platform, adapterId, conversationKey: key } },
      createdAt: at,
      parts: [],
    })) as never[]
  )
  const known = new Set((await db.messages.toArray()).map((message) => message.platformMessageId!))
  let outcome: HistoryLoadOutcome | undefined
  let resume: string | undefined
  return {
    status: () => outcome?.status,
    /** Ids added by one request, oldest first. Fails on a duplicate row. */
    async load(): Promise<string[]> {
      outcome = await loadEarlierMessages(
        { conversationKey: key, adapterId, sessionId: "sid" },
        resume
      )
      const count = outcome.status === "loaded" ? outcome.inserted : 0
      if (outcome.status === "loaded") resume = outcome.resume
      const rows = await db.messages.where("sessionId").equals("sid").sortBy("createdAt")
      const ids = rows.map((row) => row.platformMessageId!)
      expect(new Set(ids).size).toBe(ids.length)
      const added = ids.filter((id) => !known.has(id))
      added.forEach((id) => known.add(id))
      expect(count).toBe(added.length)
      return added
    },
  }
}

describe("Lark", () => {
  const CHAT = "oc_chat_001"
  interface Item {
    n: number
    at: number
    msgType?: string
  }

  /**
   * `GET /im/v1/messages` as documented: ascending unless `sort_type` says
   * otherwise, one order per page_token chain, no time range on a thread.
   */
  function simulate(items: Item[], threadId?: string) {
    const calls: URLSearchParams[] = []
    ;(invoke as jest.Mock).mockImplementation(async (cmd: string, args) => {
      if (cmd !== "connectors_http_request") return null
      const url = new URL(args.req.url)
      const reply = (data: unknown) => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ code: 0, data }),
      })
      if (url.pathname.includes("/im/v1/chats/")) return reply({ chat_mode: "group" })
      const q = url.searchParams
      calls.push(q)
      const thread = q.get("container_id_type") === "thread"
      const end = q.get("end_time")
      if (thread && (end || q.get("start_time"))) throw new Error("time range on a thread")
      const order = q.get("sort_type") ?? "ByCreateTimeAsc"
      const [offset, tokenOrder] = (q.get("page_token") ?? `0|${order}`).split("|")
      if (tokenOrder !== order) throw new Error("order changed within a page_token chain")
      const matching = items
        .filter((item) => !end || item.at < Number(end) * 1000)
        .sort((a, b) => a.at - b.at || a.n - b.n)
      if (order === "ByCreateTimeDesc") matching.reverse()
      const from = Number(offset)
      const next = from + Number(q.get("page_size") ?? 20)
      return reply({
        items: matching.slice(from, next).map((item) => ({
          message_id: `om_${item.n}`,
          chat_id: CHAT,
          chat_type: "group",
          msg_type: item.msgType ?? "text",
          body: { content: JSON.stringify({ text: String(item.n) }) },
          create_time: String(item.at),
          deleted: false,
          sender: { id: "ou_1", id_type: "open_id", sender_type: "user" },
          ...(threadId ? { thread_id: threadId } : {}),
        })),
        has_more: next < matching.length,
        ...(next < matching.length ? { page_token: `${next}|${order}` } : {}),
      })
    })
    const adapter = createLarkAdapter({
      id: "lark-1",
      displayName: "Fixture",
      appId: async () => "cli_fixture",
      appSecret: async () => "fixture",
      verificationToken: async () => "fixture",
      selfBotOpenId: "ou_self",
      transport: "long-connection",
    })
    jest.spyOn(getBus(), "listAdapters").mockReturnValue([adapter])
    return calls
  }
  const everySecond = (count: number): Item[] =>
    range(1, count).map((n) => ({ n, at: EPOCH + n * 1000 }))
  const row = (item: Item) => ({ id: `om_${item.n}`, at: item.at })
  const ids = (numbers: number[]) => numbers.map((n) => `om_${n}`)

  it("walks back from the oldest stored message without skipping the middle", async () => {
    const items = everySecond(121)
    simulate(items)
    const chat = await openSession("lark", `lark:lark-1:${CHAT}`, { containerId: CHAT }, [
      row(items[120]),
    ])
    expect(await chat.load()).toEqual(ids(range(71, 120)))
    expect(await chat.load()).toEqual(ids(range(21, 70)))
    expect(await chat.load()).toEqual(ids(range(1, 20)))
    expect(await chat.load()).toEqual([])
    expect(chat.status()).toBe("loaded")
  })

  it("continues from the stored boundary alone after the page is reopened", async () => {
    const items = everySecond(121)
    simulate(items)
    const key = `lark:lark-1:${CHAT}`
    const added: string[] = []
    let stored = [row(items[120])]
    for (let visit = 0; visit < 3; visit++) {
      const chat = await openSession("lark", key, { containerId: CHAT }, stored)
      const page = await chat.load()
      added.unshift(...page)
      stored = []
    }
    expect(added).toEqual(ids(range(1, 120)))
  })

  it("starts with the newest messages when nothing is stored", async () => {
    simulate(everySecond(80))
    const chat = await openSession("lark", `lark:lark-1:${CHAT}`, { containerId: CHAT }, [])
    expect(await chat.load()).toEqual(ids(range(31, 80)))
    expect(await chat.load()).toEqual(ids(range(1, 30)))
  })

  it("keeps messages that share the boundary's second or millisecond", async () => {
    // Forty messages per second, two per timestamp, so every page ends inside one.
    const items = range(1, 121).map((n) => ({ n, at: EPOCH + Math.floor(n / 2) * 50 }))
    simulate(items)
    const chat = await openSession("lark", `lark:lark-1:${CHAT}`, { containerId: CHAT }, [
      row(items[120]),
    ])
    const added = [await chat.load(), await chat.load(), await chat.load()]
    expect(added.map((page) => page.length)).toEqual([50, 50, 20])
    expect(added.flat().sort()).toEqual(ids(range(1, 120)).sort())
    expect(await chat.load()).toEqual([])
  })

  it("fills a page whose messages are partly unreadable from the pages behind it", async () => {
    const items = everySecond(121).map((item) =>
      item.n % 3 === 0 ? { ...item, msgType: "system" } : item
    )
    simulate(items)
    const chat = await openSession("lark", `lark:lark-1:${CHAT}`, { containerId: CHAT }, [
      row(items[120]),
    ])
    const readable = range(1, 120).filter((n) => n % 3 !== 0)
    expect(await chat.load()).toEqual(ids(readable.slice(-50)))
    expect(await chat.load()).toEqual(ids(readable.slice(0, -50)))
    expect(await chat.load()).toEqual([])
  })

  it("pages a topic from its newest reply down to the boundary", async () => {
    const items = everySecond(125)
    const calls = simulate(items, "omt_1")
    const topic = await openSession(
      "lark",
      `lark:lark-1:${CHAT}:omt_1`,
      { containerId: CHAT, topicId: "omt_1" },
      items.slice(120).map(row)
    )
    expect(await topic.load()).toEqual(ids(range(71, 120)))
    expect(await topic.load()).toEqual(ids(range(21, 70)))
    expect(await topic.load()).toEqual(ids(range(1, 20)))
    expect(await topic.load()).toEqual([])
    expect(topic.status()).toBe("loaded")
    expect(calls[0].get("container_id_type")).toBe("thread")
  })

  it("gets past more stored topic replies than one call can page over", async () => {
    const items = everySecond(1060)
    simulate(items, "omt_1")
    const topic = await openSession(
      "lark",
      `lark:lark-1:${CHAT}:omt_1`,
      { containerId: CHAT, topicId: "omt_1" },
      items.slice(60).map(row)
    )
    expect(await topic.load()).toEqual([])
    expect(await topic.load()).toEqual(ids(range(11, 60)))
    expect(await topic.load()).toEqual(ids(range(1, 10)))
  })
})

describe("Slack", () => {
  const CHANNEL = "C1001"
  const ts = (n: number) => `${EPOCH / 1000 + n}.000001`
  const row = (n: number) => ({ id: ts(n), at: EPOCH + n * 1000 })

  /**
   * Replies come earliest first with the root always included; channel history
   * comes newest first. `pageSize` stands for the platform's own limit.
   */
  function simulate(count: number, pageSize: number) {
    ;(invoke as jest.Mock).mockImplementation(async (cmd: string, args) => {
      if (cmd !== "connectors_http_request") return null
      const url = new URL(args.req.url)
      const replies = url.pathname.endsWith("conversations.replies")
      const latest = Number(url.searchParams.get("latest") ?? Infinity)
      const items = range(0, count)
        .filter((n) => (replies && n === 0) || Number(ts(n)) < latest)
        .map((n) => ({
          type: "message",
          user: "U1",
          text: `item ${n}`,
          ts: ts(n),
          ...(replies ? { thread_ts: ts(0) } : {}),
        }))
      if (!replies) items.reverse()
      const from = Number(url.searchParams.get("cursor") ?? 0)
      const next = from + pageSize
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          messages: items.slice(from, next),
          has_more: next < items.length,
          response_metadata: { next_cursor: next < items.length ? String(next) : "" },
        }),
      }
    })
    const adapter = createSlackAdapter({
      id: "slack-1",
      displayName: "Fixture",
      botToken: async () => "fixture",
      signingSecret: async () => "fixture",
      selfId: "U_SELF",
      transport: "socket-mode",
    })
    jest.spyOn(getBus(), "listAdapters").mockReturnValue([adapter])
  }

  it.each([200, 15])(
    "walks a thread back without skipping the middle (%i replies per page)",
    async (pageSize) => {
      simulate(121, pageSize)
      const thread = await openSession(
        "slack",
        `slack:slack-1:${CHANNEL}:${ts(0)}`,
        { containerId: CHANNEL, topicId: ts(0) },
        [row(121)]
      )
      expect(await thread.load()).toEqual(range(71, 120).map(ts))
      expect(await thread.load()).toEqual(range(21, 70).map(ts))
      expect(await thread.load()).toEqual(range(1, 20).map(ts))
      expect(await thread.load()).toEqual([])
      expect(thread.status()).toBe("loaded")
    }
  )

  it("reports a thread it cannot reach the end of instead of storing its start", async () => {
    simulate(200, 15)
    const thread = await openSession(
      "slack",
      `slack:slack-1:${CHANNEL}:${ts(0)}`,
      { containerId: CHANNEL, topicId: ts(0) },
      [row(200)]
    )
    expect(await thread.load()).toEqual([])
    expect(thread.status()).toBe("failed")
  })

  it("still walks an ordinary channel back", async () => {
    simulate(121, 200)
    const channel = await openSession(
      "slack",
      `slack:slack-1:${CHANNEL}`,
      { containerId: CHANNEL },
      [row(121)]
    )
    expect(await channel.load()).toEqual(range(71, 120).map(ts))
    expect(await channel.load()).toEqual(range(21, 70).map(ts))
    expect(await channel.load()).toEqual(range(0, 20).map(ts))
    expect(await channel.load()).toEqual([])
  })
})
