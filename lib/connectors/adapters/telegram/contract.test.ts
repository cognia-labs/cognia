// Generic adapter contract suite, parameterised on adapter factory + fixture
// set. Phase 1 only points it at the Telegram adapter; Phase 2 will reuse the
// same harness for Discord/Slack/Lark/OneBot.
//
// Each `it()` exercises one advertised capability flag end-to-end:
// build adapter → mock the Tauri HTTP wrapper → call the adapter method →
// assert the outbound HTTP request shape (URL + payload) matches what the
// platform expects.

import { invoke } from "@tauri-apps/api/core"
import { deliveryTargetFromEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import { createTelegramAdapter } from "./index"
import { parseTelegramUpdate } from "./parse"

const mockInvoke = invoke as jest.Mock

function makeSendOkResp(messageId = 42) {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify({ ok: true, result: { message_id: messageId } }),
  }
}

function makeAdapter() {
  return createTelegramAdapter({
    id: "tg-contract",
    displayName: "Contract Test Bot",
    transport: "longpoll",
    botToken: async () => "TOKEN",
    selfId: "100",
  })
}

/**
 * Pull the most recent connectors_http_request payload out of the mock so we
 * can assert URL + body in one place per test.
 */
function lastHttpCall(): { url: string; method: string; body: Record<string, unknown> } {
  const calls = mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === "connectors_http_request")
  expect(calls.length).toBeGreaterThan(0)
  const last = calls[calls.length - 1]
  const req = (last[1] as { req: { url: string; method: string; body?: string } }).req
  return {
    url: req.url,
    method: req.method,
    body: req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {},
  }
}

describe("Telegram adapter contract suite", () => {
  beforeEach(() => {
    mockInvoke.mockReset()
  })

  describe("send.text capability", () => {
    it("plain text segment becomes sendMessage", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const req: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 123 },
        segments: [{ type: "text", text: "hello world" }],
        metadata: { idempotencyKey: "k1" },
      }
      const result = await adapter.send(req)
      expect(result.ok).toBe(true)
      const call = lastHttpCall()
      expect(call.url).toMatch(/sendMessage$/)
      expect(call.method).toBe("POST")
      expect(call.body).toMatchObject({ chat_id: 123, text: "hello world" })
      expect(call.body.parse_mode).toBeUndefined()
    })
  })

  describe("send.markdown capability", () => {
    it("markdown renders as MarkdownV2 entities, not escaped source (audited fix #5)", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const req: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 1 },
        segments: [
          { type: "markdown", md: "**bold** and _italic_ + (parens) [link](https://x.dev)" },
        ],
        metadata: { idempotencyKey: "k2" },
      }
      await adapter.send(req)
      const call = lastHttpCall()
      expect(call.body.parse_mode).toBe("MarkdownV2")
      // markup converted, plain-text specials escaped
      expect(call.body.text).toBe("*bold* and _italic_ \\+ \\(parens\\) [link](https://x.dev)")
    })

    it("code fences escape only ` and \\ inside the pre entity (audited fix #4a)", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const req: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 1 },
        segments: [{ type: "markdown", md: "```ts\na.b(1)\n```" }],
        metadata: { idempotencyKey: "k2b" },
      }
      await adapter.send(req)
      const call = lastHttpCall()
      expect(call.body.text).toBe("```ts\na.b(1)\n```")
    })
  })

  describe("send.image capability", () => {
    it("image segment becomes sendPhoto", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const req: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 1 },
        segments: [{ type: "image", url: "https://example.com/p.png", alt: "pic" }],
        metadata: { idempotencyKey: "k3" },
      }
      await adapter.send(req)
      const call = lastHttpCall()
      expect(call.url).toMatch(/sendPhoto$/)
      expect(call.body).toMatchObject({ chat_id: 1, photo: "https://example.com/p.png" })
    })
  })

  describe("send.reply capability", () => {
    it("OutboundRequest.replyTo becomes reply_parameters (Bot API 7.0, audited fix #6)", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const req: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 7 },
        segments: [{ type: "text", text: "ok" }],
        replyTo: { messageId: "42" },
        metadata: { idempotencyKey: "k4" },
      }
      await adapter.send(req)
      const call = lastHttpCall()
      expect(call.body.reply_parameters).toEqual({ message_id: 42 })
      expect(call.body.reply_to_message_id).toBeUndefined()
    })
  })

  describe("send.thread capability", () => {
    it("OutboundRequest.threadId becomes message_thread_id (forum topic)", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const req: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 9 },
        segments: [{ type: "text", text: "topic msg" }],
        threadId: "55",
        metadata: { idempotencyKey: "k5" },
      }
      await adapter.send(req)
      const call = lastHttpCall()
      expect(call.body.message_thread_id).toBe(55)
    })

    it.each([42, 88])("answers in topic %s, the one the message came from", async (topic) => {
      const inbound = parseTelegramUpdate("tg-contract", "100", {
        update_id: topic,
        message: {
          message_id: topic + 1_000,
          message_thread_id: topic,
          is_topic_message: true,
          chat: { id: -500, type: "supergroup", is_forum: true },
          from: { id: 10, is_bot: false, first_name: "member" },
          date: 123,
          text: "hi",
        },
      })!
      const target = deliveryTargetFromEvent(inbound)
      const reply: OutboundRequest = {
        conversationRef: target.conversationRef,
        deliveryTarget: target,
        segments: [
          { type: "text", text: "reply" },
          { type: "image", url: "https://example.com/a.png" },
        ],
        metadata: { idempotencyKey: `topic-${topic}` },
      }
      mockInvoke.mockResolvedValue(makeSendOkResp())
      const adapter = makeAdapter()
      await adapter.send(reply)
      // An approval card names the topic itself, from the same address.
      await adapter.send({ ...reply, threadId: target.address.topicId })
      await adapter.setTyping!(inbound.conversationKey, true)
      const bodies = mockInvoke.mock.calls
        .filter(([cmd]: [string]) => cmd === "connectors_http_request")
        .map(([, args]) => JSON.parse(args.req.body) as Record<string, unknown>)
      expect(bodies).toHaveLength(5)
      for (const body of bodies)
        expect(body).toMatchObject({ chat_id: "-500", message_thread_id: topic })
    })
  })

  describe("edit capability", () => {
    it("edit() routes to editMessageText with message_id (bare id + ref chatId)", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const patch: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 11 },
        segments: [{ type: "text", text: "edited" }],
        metadata: { idempotencyKey: "k6" },
      }
      await adapter.edit!("777", patch)
      const call = lastHttpCall()
      expect(call.url).toMatch(/editMessageText$/)
      expect(call.body).toMatchObject({ chat_id: 11, message_id: 777, text: "edited" })
    })

    it("edit() accepts the composite chatId:messageId and preserves formatting entities", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp())
      const adapter = makeAdapter()
      const patch: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 11 },
        segments: [{ type: "markdown", md: "**edited**" }],
        metadata: { idempotencyKey: "k6b" },
      }
      await adapter.edit!("11:777", patch)
      const call = lastHttpCall()
      expect(call.url).toMatch(/editMessageText$/)
      expect(call.body).toMatchObject({
        chat_id: "11",
        message_id: 777,
        text: "edited",
        entities: [{ type: "bold", offset: 0, length: 6 }],
      })
    })
  })

  describe("delete capability", () => {
    it("delete() sends chat_id + message_id from the composite id (audited fix #1)", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp(0))
      const adapter = makeAdapter()
      await adapter.delete!("11:88")
      const call = lastHttpCall()
      expect(call.url).toMatch(/deleteMessage$/)
      expect(call.body.chat_id).toBe("11")
      expect(call.body.message_id).toBe(88)
    })

    it("delete() rejects a bare message id instead of silently 400ing", async () => {
      const adapter = makeAdapter()
      await expect(adapter.delete!("88")).rejects.toThrow(/chatId:messageId/)
      expect(
        mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === "connectors_http_request")
      ).toHaveLength(0)
    })
  })

  describe("send.reaction capability (2-arg PlatformAdapter contract, audited fix #1)", () => {
    it("addReaction(messageId, emojiType) parses the composite and returns a ReactionRef", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp(0))
      const adapter = makeAdapter() as ReturnType<typeof createTelegramAdapter> & {
        addReaction: (messageId: string, emojiType: string) => Promise<{ reactionId?: string }>
      }
      const ref = await adapter.addReaction("123:42", "👍")
      const call = lastHttpCall()
      expect(call.url).toMatch(/setMessageReaction$/)
      expect(call.body.chat_id).toBe("123")
      expect(call.body.message_id).toBe(42)
      expect(call.body.reaction).toEqual([{ type: "emoji", emoji: "👍" }])
      expect(ref).toEqual({ reactionId: "👍" })
    })

    it("removeReaction clears the bot's reaction list (empty setMessageReaction)", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp(0))
      const adapter = makeAdapter() as ReturnType<typeof createTelegramAdapter> & {
        removeReaction: (messageId: string, reactionId: string) => Promise<void>
      }
      await adapter.removeReaction("123:42", "👍")
      const call = lastHttpCall()
      expect(call.url).toMatch(/setMessageReaction$/)
      expect(call.body.chat_id).toBe("123")
      expect(call.body.message_id).toBe(42)
      expect(call.body.reaction).toEqual([])
    })

    it("addReaction rejects a malformed (bare) message id", async () => {
      const adapter = makeAdapter() as ReturnType<typeof createTelegramAdapter> & {
        addReaction: (messageId: string, emojiType: string) => Promise<unknown>
      }
      await expect(adapter.addReaction("42", "👍")).rejects.toThrow(/chatId:messageId/)
    })
  })

  describe("typing capability", () => {
    it("setTyping(on=true) routes to sendChatAction", async () => {
      mockInvoke.mockResolvedValueOnce(makeSendOkResp(0))
      const adapter = makeAdapter()
      await adapter.setTyping!("telegram:tg-contract:42", true)
      const call = lastHttpCall()
      expect(call.url).toMatch(/sendChatAction$/)
      expect(call.body).toMatchObject({ chat_id: "42", action: "typing" })
    })

    it("setTyping(on=false) is a no-op (Telegram has no stop-typing)", async () => {
      const adapter = makeAdapter()
      await adapter.setTyping!("telegram:tg-contract:42", false)
      expect(
        mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === "connectors_http_request")
      ).toHaveLength(0)
    })
  })

  describe("send.text + send.image sequence (mixed segments)", () => {
    it("emits multiple outbound calls in order", async () => {
      mockInvoke
        .mockResolvedValueOnce(makeSendOkResp(101))
        .mockResolvedValueOnce(makeSendOkResp(102))
      const adapter = makeAdapter()
      const req: OutboundRequest = {
        conversationRef: { platform: "telegram", adapterId: "tg-contract", chatId: 1 },
        segments: [
          { type: "text", text: "look:" },
          { type: "image", url: "https://example.com/p.png" },
        ],
        metadata: { idempotencyKey: "k7" },
      }
      const result = await adapter.send(req)
      expect(result.ok).toBe(true)
      const httpCalls = mockInvoke.mock.calls.filter(
        ([cmd]: [string]) => cmd === "connectors_http_request"
      )
      expect(httpCalls).toHaveLength(2)
      const urls = httpCalls.map((c) => (c[1] as { req: { url: string } }).req.url)
      expect(urls[0]).toMatch(/sendMessage$/)
      expect(urls[1]).toMatch(/sendPhoto$/)
    })
  })

  describe("history.fetch capability (intentionally absent)", () => {
    it("is NOT declared (Telegram Bot API exposes no chat-history endpoint)", () => {
      const adapter = makeAdapter()
      expect(adapter.meta.capabilities).not.toContain("history.fetch")
      expect(adapter.fetchHistory).toBeUndefined()
    })
  })
})
