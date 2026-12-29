/** @jest-environment jsdom */
/**
 * What the outbound queue records for an adapter's answer, with the real
 * adapters and runner and the platforms simulated at the HTTP boundary.
 */

import { invoke } from "@tauri-apps/api/core"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  enqueueOutbound,
  markSending,
  retryOutboundJob,
  STALE_SENDING_GRACE_MS,
} from "@/lib/db/outbound-jobs"
import {
  __resetAdapterRuntimeStateForTesting,
  startOutboundRunner,
} from "@/lib/connectors/outbound-runner"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/index"
import { createDiscordAdapter } from "./discord"
import { createLarkAdapter } from "./lark"
import { createSlackAdapter } from "./slack"
import { createTelegramAdapter } from "./telegram"
import { createWechatOaAdapter } from "./wechat-oa"

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchConnectorDecision: async () => ({ action: "allow" }),
  }),
}))
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: jest.fn(async () => true),
}))
jest.mock("@/lib/auth-providers/feishu/auth", () => ({
  ...jest.requireActual("@/lib/auth-providers/feishu/auth"),
  getTenantToken: jest.fn(async () => "fixture"),
}))

const mockInvoke = invoke as jest.Mock
const secret = async () => "fixture"
const restore = setupDbTestFixture({ seeded: false })

beforeEach(async () => {
  await restore()
  __resetAdapterRuntimeStateForTesting()
  mockInvoke.mockReset()
})

/** One process lifetime of the runner: drain what is due, then stop. */
async function runOnce(adapter: PlatformAdapter): Promise<void> {
  const controller = new AbortController()
  let sawLane = false
  let settle!: () => void
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  const running = startOutboundRunner({
    adapters: new Map([[adapter.id, adapter]]),
    pollIntervalMs: 1,
    signal: controller.signal,
    jitter: () => 0,
    settings: () => ({ agentPermissions: { outboundAuthorization: "shadow" } }),
    onSchedulerState: ({ laneCount, dueBatchSize }) => {
      sawLane ||= laneCount > 0
      if (laneCount === 0 && (sawLane || dueBatchSize === 0)) settle()
    },
  })
  await settled
  controller.abort()
  await running
}

const enqueue = (
  platform: string,
  ref: Record<string, unknown>,
  request: Partial<OutboundRequest>
) =>
  enqueueOutbound({
    adapterId: platform,
    conversationKey: `${platform}:${platform}:chat`,
    source: "manual",
    request: {
      conversationRef: { platform, adapterId: platform, ...ref } as never,
      segments: [{ type: "text", text: "hi" }],
      metadata: { idempotencyKey: `${platform}-key` },
      ...request,
    },
  })
const job = (id: string) => getDb().outboundQueue.get(id)

describe("a create call answered with a 2xx", () => {
  const platforms = {
    slack: {
      ref: { channelId: "C1" },
      make: () =>
        createSlackAdapter({
          id: "slack",
          displayName: "Slack",
          botToken: secret,
          signingSecret: secret,
          selfId: "U_SELF",
          transport: "socket-mode",
        }),
      confirmed: '{"ok":true,"channel":"C1","ts":"1.2"}',
      messageId: "C1:1.2",
      rejected: { status: 200, body: '{"ok":false,"error":"channel_not_found"}' },
    },
    discord: {
      ref: { channelId: "11" },
      make: () =>
        createDiscordAdapter({
          id: "discord",
          displayName: "Discord",
          botToken: secret,
          selfId: "1",
        }),
      confirmed: '{"id":"77"}',
      messageId: "11:77",
      rejected: { status: 400, body: '{"message":"Invalid Form Body"}' },
    },
    lark: {
      ref: { channelId: "oc_1" },
      make: () =>
        createLarkAdapter({
          id: "lark",
          displayName: "Lark",
          appId: secret,
          appSecret: secret,
          verificationToken: secret,
          selfBotOpenId: "ou_self",
          transport: "long-connection",
        }),
      confirmed: '{"code":0,"data":{"message_id":"om_1"}}',
      messageId: "om_1",
      rejected: { status: 200, body: '{"code":230002,"msg":"bot not in chat"}' },
    },
    telegram: {
      ref: { chatId: "5" },
      make: () =>
        createTelegramAdapter({
          id: "telegram",
          displayName: "Telegram",
          transport: "longpoll",
          botToken: secret,
          selfId: "1",
        }),
      confirmed: '{"ok":true,"result":{"message_id":7}}',
      messageId: "5:7",
      rejected: { status: 400, body: '{"ok":false,"description":"Bad Request: chat not found"}' },
    },
  } as const
  const answers = (response: { status: number; body: string }) => {
    let calls = 0
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "connectors_http_request") return undefined
      calls++
      return { headers: {}, ...response }
    })
    return () => calls
  }

  describe.each(Object.keys(platforms) as Array<keyof typeof platforms>)("%s", (name) => {
    const platform = platforms[name]

    it.each(["", '{"ok":tr', "{}", "null"])(
      "is held for reconciliation when it names no message (%j)",
      async (body) => {
        const calls = answers({ status: 200, body })
        const first = await enqueue(name, platform.ref, {})
        const second = await enqueue(name, platform.ref, {})
        await runOnce(platform.make())
        expect(await job(first.id)).toMatchObject({
          status: "delivery_unknown",
          lastErrorCode: "delivery_unknown",
          attempts: 1,
        })
        // The same key again finds no delivery to stand on.
        expect(await job(second.id)).not.toMatchObject({ status: "sent" })
        expect(calls()).toBeGreaterThan(0)
      }
    )

    it("is sent once when it names the message, and serves the same key from it", async () => {
      const calls = answers({ status: 200, body: platform.confirmed })
      const first = await enqueue(name, platform.ref, {})
      const second = await enqueue(name, platform.ref, {})
      await runOnce(platform.make())
      const sent = { status: "sent", platformMessageId: platform.messageId }
      expect(await job(first.id)).toMatchObject(sent)
      expect(await job(second.id)).toMatchObject(sent)
      expect(calls()).toBe(1)
    })

    it("stays a definite rejection when the platform refuses it", async () => {
      answers(platform.rejected)
      const row = await enqueue(name, platform.ref, {})
      await runOnce(platform.make())
      expect(await job(row.id)).toMatchObject({
        status: "deadlettered",
        lastErrorCode: "platform_4xx",
      })
    })
  })
})

describe("a message that becomes several on the platform", () => {
  const text = (value: string) => ({ type: "text" as const, text: value })
  const base = { displayName: "Bot", botToken: secret, selfId: "1" }
  const platforms = {
    discord: {
      ref: { channelId: "11" },
      segments: [text(`${"a".repeat(2_000)}b`)],
      make: () => createDiscordAdapter({ ...base, id: "discord" }),
      confirmed: (id: number) => JSON.stringify({ id: String(id) }),
      messageId: (id: number) => `11:${id}`,
    },
    telegram: {
      ref: { chatId: "5" },
      segments: [text(`${"a".repeat(4_096)}b`)],
      make: () => createTelegramAdapter({ ...base, id: "telegram", transport: "longpoll" }),
      confirmed: (id: number) => JSON.stringify({ ok: true, result: { message_id: id } }),
      messageId: (id: number) => `5:${id}`,
    },
  }

  describe.each(Object.keys(platforms) as Array<keyof typeof platforms>)("%s", (name) => {
    const platform = platforms[name]
    const refused = { status: 400, body: '{"ok":false,"message":"no"}' }

    /** Answers each send from `replies`, a message id or a refusal, and keeps what was sent. */
    function answering(replies: Array<number | typeof refused>) {
      const wire: string[] = []
      mockInvoke.mockImplementation(async (cmd: string, args) => {
        if (cmd !== "connectors_http_request") return undefined
        wire.push(args.req.body)
        const reply = replies.shift() ?? refused
        return {
          headers: {},
          ...(typeof reply === "number" ? { status: 200, body: platform.confirmed(reply) } : reply),
        }
      })
      return wire
    }

    it("goes on at the refused part when a person sends it again", async () => {
      const wire = answering([1, refused, 2])
      const row = await enqueue(name, platform.ref, { segments: platform.segments })
      await runOnce(platform.make())
      expect(await job(row.id)).toMatchObject({
        status: "deadlettered",
        deliveredParts: [{ id: platform.messageId(1) }],
      })

      await retryOutboundJob(row.id, "deadlettered")
      await runOnce(platform.make())
      expect(await job(row.id)).toMatchObject({
        status: "sent",
        platformMessageId: platform.messageId(2),
        deliveredParts: [{ id: platform.messageId(1) }, { id: platform.messageId(2) }],
      })
      expect(wire).toHaveLength(3)
      expect(wire[2]).toBe(wire[1])
      expect(wire[1]).not.toBe(wire[0])
    })
  })

  it("waits out a rate limit between two Telegram parts by itself", async () => {
    const wire: string[] = []
    const { ref, segments, make, confirmed } = platforms.telegram
    mockInvoke.mockImplementation(async (cmd: string, args) => {
      if (cmd !== "connectors_http_request") return undefined
      wire.push(args.req.body)
      return wire.length === 2
        ? {
            status: 429,
            headers: {},
            body: '{"ok":false,"error_code":429,"parameters":{"retry_after":1}}',
          }
        : { status: 200, headers: {}, body: confirmed(wire.length) }
    })
    const row = await enqueue("telegram", ref, { segments })
    await runOnce(make())
    expect(await job(row.id)).toMatchObject({ status: "failed", deliveredParts: [{ id: "5:1" }] })

    __resetAdapterRuntimeStateForTesting()
    await getDb().outboundQueue.update(row.id, { nextAttemptAt: Date.now() })
    await runOnce(make())
    expect(await job(row.id)).toMatchObject({ status: "sent", platformMessageId: "5:3" })
    expect(wire).toHaveLength(3)
    expect(wire[2]).toBe(wire[1])
  })
})

describe("a WeChat Official Account message of several parts", () => {
  /** Answers `custom/send` from `replies` and records each part that was sent. */
  function wechat(replies: string[]) {
    const sent: string[] = []
    mockInvoke.mockImplementation(async (cmd: string, args) => {
      if (cmd !== "connectors_http_request") return undefined
      sent.push(JSON.parse(args.req.body).msgtype)
      return { status: 200, headers: {}, body: replies.shift() ?? '{"errcode":0}' }
    })
    return sent
  }
  // A new instance per run stands for a restarted Host.
  const restarted = () =>
    createWechatOaAdapter({ id: "wechat-oa", displayName: "OA", accessToken: secret })
  const enqueueParts = () =>
    enqueue(
      "wechat-oa",
      { openId: "user" },
      {
        segments: [
          { type: "text", text: "summary" },
          { type: "image", url: "wxmedia://file" },
        ],
      }
    )

  it("resumes a dead-lettered job at the rejected part", async () => {
    const sent = wechat(['{"errcode":0}', '{"errcode":45002}'])
    const row = await enqueueParts()
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "deadlettered", deliveredParts: [{}] })

    await retryOutboundJob(row.id, "deadlettered")
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "sent", deliveredParts: [{}, {}] })
    expect(sent).toEqual(["text", "image", "image"])
  })

  it("retries a transient rejection by itself without repeating the first part", async () => {
    const sent = wechat(['{"errcode":0}', '{"errcode":-1}'])
    const row = await enqueueParts()
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "failed", deliveredParts: [{}] })

    await getDb().outboundQueue.update(row.id, { nextAttemptAt: Date.now() })
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "sent" })
    expect(sent).toEqual(["text", "image", "image"])
  })

  it("does not replay a part whose outcome is unknown until an operator retries it", async () => {
    const sent = wechat(['{"errcode":0}', ""])
    const row = await enqueueParts()
    await runOnce(restarted())
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "delivery_unknown", deliveredParts: [{}] })
    expect(sent).toEqual(["text", "image"])

    await retryOutboundJob(row.id, "delivery_unknown")
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "sent" })
    expect(sent).toEqual(["text", "image", "image"])
  })

  it("keeps the recorded prefix when the Host stopped mid-send", async () => {
    const sent = wechat([])
    const row = await enqueueParts()
    await markSending(row.id, Date.now() - STALE_SENDING_GRACE_MS - 5)
    await getDb().outboundQueue.update(row.id, { deliveredParts: [{}] })
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "delivery_unknown" })
    expect(sent).toEqual([])

    await retryOutboundJob(row.id, "delivery_unknown")
    await runOnce(restarted())
    expect(await job(row.id)).toMatchObject({ status: "sent" })
    expect(sent).toEqual(["image"])
  })
})
