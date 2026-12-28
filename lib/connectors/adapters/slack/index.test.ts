/**
 * @jest-environment jsdom
 */

import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { waitFor } from "@testing-library/react"
import { getBus, registerInboundAcceptanceHook } from "@/lib/connectors/bus"
import { enrichSlackInboundMedia } from "./inbound-media"
import { createSlackAdapter } from "./index"
import type {
  AdapterContext,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/index"

jest.mock("@/lib/connectors/bus", () => {
  const bus = {
    dispatchConnectorCallback: jest.fn(),
    registerInboundMediaEnricher: jest.fn(),
    unregisterInboundMediaEnricher: jest.fn(),
  }
  return { getBus: () => bus, registerInboundAcceptanceHook: jest.fn() }
})

jest.mock("./inbound-media", () => ({ enrichSlackInboundMedia: jest.fn() }))

jest.mock("@/lib/file/file-operations", () => ({ statFile: jest.fn() }))

import { statFile } from "@/lib/file/file-operations"

const mockInvoke = invoke as jest.Mock
const mockListen = listen as jest.Mock
const mockDispatchCallback = getBus().dispatchConnectorCallback as jest.Mock
const mockStatFile = statFile as jest.Mock

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSendOkResp(ts = "1234567890.123456") {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify({ ok: true, ts }),
  }
}

function makeErrResp(status = 400, errorCode = "channel_not_found") {
  return {
    status,
    headers: {},
    body: JSON.stringify({ ok: false, error: errorCode }),
  }
}

function makeCtx(): { ctx: AdapterContext; emitted: NormalizedInboundEvent[] } {
  const emitted: NormalizedInboundEvent[] = []
  const ctx: AdapterContext = {
    emit: jest.fn(async (e: NormalizedInboundEvent) => {
      emitted.push(e)
    }),
    tauri: {
      httpRequest: jest.fn(),
      openWs: jest.fn(),
      fetchAttachment: jest.fn(),
      bindWebhookRoute: jest.fn(),
      unbindWebhookRoute: jest.fn(),
      publicBaseUrl: jest.fn(),
    },
    secrets: {
      get: jest.fn(),
      set: jest.fn(),
      delete: jest.fn(),
      list: jest.fn(),
    },
    logger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
    signal: new AbortController().signal,
    adapterId: "sl-test",
  }
  return { ctx, emitted }
}

function makeAdapter(transport: "socket-mode" | "events-api-webhook" = "socket-mode") {
  return createSlackAdapter({
    id: "sl-1",
    displayName: "My Slack Bot",
    botToken: async () => "xoxb-test-token",
    appToken: async () => "xapp-test-token",
    signingSecret: async () => "signing-secret",
    selfId: "UBOT123",
    transport,
  })
}

describe("runtime capabilities", () => {
  it("resolves IM peers from verified chat info and opens only the requested private peer", async () => {
    mockInvoke.mockImplementation(
      async (cmd: string, args?: { req?: { url?: string; body?: string } }) => {
        if (cmd !== "connectors_http_request") return undefined
        const url = args?.req?.url ?? ""
        const channel = url.includes("conversations.open")
          ? { id: "D1", is_im: true, user: "UOWNER" }
          : { is_im: true, user: "UOWNER" }
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, channel }) }
      }
    )
    const adapter = makeAdapter()
    await expect(adapter.resolvePersonalAudience!("slack:sl-1:D1")).resolves.toMatchObject({
      kind: "person",
      person: { remoteUserId: "UOWNER" },
    })
    await expect(adapter.personalDirectConversation!("UOWNER")).resolves.toBe("slack:sl-1:D1")
    await expect(adapter.personalDirectConversation!("UOTHER")).resolves.toBeUndefined()
  })
  it("gates assistant-only presentation features without disabling live steering", () => {
    const basic = makeAdapter()
    expect(basic.runPresentation).toBeUndefined()
    expect(basic.runtimeCapabilities).toEqual(
      expect.objectContaining({
        liveSteer: true,
        textStreaming: false,
        componentMutation: false,
        suggestedPrompts: false,
      })
    )

    const assistant = createSlackAdapter({
      id: "sl-assistant",
      displayName: "Assistant Bot",
      botToken: async () => "xoxb-test-token",
      signingSecret: async () => "signing-secret",
      selfId: "UBOT123",
      transport: "socket-mode",
      assistantAppEnabled: true,
    })
    expect(assistant.runPresentation).toBeDefined()
    expect(assistant.runtimeCapabilities).toEqual(
      expect.objectContaining({
        liveSteer: true,
        textStreaming: true,
        componentMutation: true,
        suggestedPrompts: true,
      })
    )
  })
})

// ---------------------------------------------------------------------------
// Fake socket-mode session
// ---------------------------------------------------------------------------

function createFakeSocketModeSession() {
  let messageHandler: ((event: { payload: string }) => void) | null = null
  let closeHandler: (() => void) | null = null
  let listenCallCount = 0
  let handlersResolve: () => void = () => {}
  const handlersReadyP = new Promise<void>((r) => {
    handlersResolve = r
  })

  const listenImpl = jest.fn().mockImplementation(async (eventName: string, handler: unknown) => {
    listenCallCount++
    if ((eventName as string).endsWith("/message")) {
      messageHandler = handler as (event: { payload: string }) => void
    } else if ((eventName as string).endsWith("/close")) {
      closeHandler = handler as () => void
    }
    if (listenCallCount >= 2) handlersResolve()
    return jest.fn()
  })

  return {
    listenImpl,
    waitForListeners: () => handlersReadyP,
    push(payload: unknown) {
      messageHandler?.({ payload: JSON.stringify(payload) })
    },
    triggerClose() {
      closeHandler?.()
    },
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createSlackAdapter", () => {
  it("rejects edits requiring multiple Slack messages instead of dropping later blocks", async () => {
    const result = await makeAdapter().edit!("chan-1:123.456", {
      conversationRef: { platform: "slack", adapterId: "test", channelId: "chan-1" },
      segments: Array.from({ length: 51 }, (_, i) => ({
        type: "text" as const,
        text: `Line ${i}`,
      })),
      metadata: { idempotencyKey: "edit-overflow" },
    })
    expect(result.error).toMatchObject({ code: "validation", retryable: false })
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("edit() preserves native A2UI content", async () => {
    mockInvoke.mockResolvedValue(makeSendOkResp("123.456"))
    const adapter = makeAdapter()
    const result = await adapter.edit!("chan-1:123.456", {
      conversationRef: { platform: "slack", adapterId: "test", channelId: "chan-1" },
      segments: [
        {
          type: "a2ui",
          surfaceId: "surface",
          plainTextMirror: "fallback",
          content: {
            components: { root: { id: "root", component: "Text", text: "Native updated text" } },
            dataModel: {},
            rootId: "root",
          },
        },
      ],
      metadata: { idempotencyKey: "edit-native" },
    })
    expect(result.ok).toBe(true)
    const body = JSON.parse(
      (mockInvoke.mock.calls.at(-1)?.[1] as { req: { body: string } }).req.body
    )
    expect(body.blocks).toContainEqual({
      type: "section",
      text: { type: "mrkdwn", text: "Native updated text" },
    })
  })

  beforeEach(() => {
    mockInvoke.mockReset()
    mockListen.mockReset()
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_ws_open") return "ws-handle-id"
      if (cmd === "connectors_ws_send") return undefined
      if (cmd === "connectors_ws_close") return undefined
      return makeSendOkResp()
    })
    mockListen.mockResolvedValue(jest.fn())
    mockDispatchCallback.mockReset()
    jest.mocked(registerInboundAcceptanceHook).mockClear()
    jest.mocked(getBus().registerInboundMediaEnricher).mockClear()
    jest.mocked(getBus().unregisterInboundMediaEnricher).mockClear()
    jest.mocked(enrichSlackInboundMedia).mockReset().mockResolvedValue(undefined)
    mockStatFile.mockReset()
  })

  it("exposes correct meta", () => {
    const adapter = makeAdapter()
    expect(adapter.id).toBe("sl-1")
    expect(adapter.meta.type).toBe("slack")
    expect(adapter.meta.displayName).toBe("My Slack Bot")
    expect(adapter.meta.version).toBe("0.1.0")
    expect(adapter.meta.transportModes).toContain("gateway")
    expect(adapter.meta.capabilities).toContain("send.text")
  })

  it("exposes webhook transport mode for events-api-webhook", () => {
    const adapter = makeAdapter("events-api-webhook")
    expect(adapter.meta.transportModes).toContain("webhook")
  })

  it("health() starts as 'starting'", () => {
    const adapter = makeAdapter()
    expect(adapter.health().state).toBe("starting")
  })

  it("health() stays 'starting' after start() until the first hello", async () => {
    const adapter = makeAdapter()
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    // No hello frame has arrived — the connection is not confirmed yet.
    expect(adapter.health().state).toBe("starting")
    await adapter.stop()
  })

  it("health() is 'down' after stop()", async () => {
    const adapter = makeAdapter()
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    await adapter.stop()
    expect(adapter.health().state).toBe("down")
  })

  it("start() is idempotent (second call is no-op)", async () => {
    const adapter = makeAdapter()
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    await adapter.start(ctx) // second call
    expect(adapter.health().state).toBe("starting")
    await adapter.stop()
  })

  it("start() sets health to degraded with a reason when socket-mode lacks an appToken", async () => {
    const adapter = createSlackAdapter({
      id: "sl-no-app",
      displayName: "No App Token",
      botToken: async () => "xoxb-token",
      signingSecret: async () => "secret",
      selfId: "UBOT",
      transport: "socket-mode",
      // appToken intentionally omitted
    })
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    const health = adapter.health()
    expect(health.state).toBe("degraded")
    expect(health.reason).toMatch(/app-level token/)
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("missing app token"),
      expect.objectContaining({ adapterId: "sl-no-app" })
    )
  })

  it("start() with events-api-webhook stays running (stub)", async () => {
    const adapter = makeAdapter("events-api-webhook")
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    expect(adapter.health().state).toBe("running")
    await adapter.stop()
  })

  it("start() drives socket-mode events and emits parsed events", async () => {
    const session = createFakeSocketModeSession()
    mockListen.mockImplementation(session.listenImpl)

    // First invoke: apps.connections.open returns a WSS URL
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_ws_open") return "ws-handle-x"
      if (cmd === "connectors_ws_send") return undefined
      if (cmd === "connectors_ws_close") return undefined
      if (cmd === "connectors_http_request") {
        // First HTTP call is apps.connections.open
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=x" }),
        }
      }
      return makeSendOkResp()
    })

    const adapter = createSlackAdapter({
      id: "sl-evt",
      displayName: "Event Test Bot",
      botToken: async () => "xoxb-token",
      appToken: async () => "xapp-token",
      signingSecret: async () => "secret",
      selfId: "UBOT999",
      transport: "socket-mode",
    })

    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)

    await session.waitForListeners()
    expect(adapter.health().state).toBe("starting")

    // Send hello to set up connection
    session.push({ type: "hello", num_connections: 1 })
    await new Promise((r) => setTimeout(r, 20))
    // hello confirms the connection — health flips to running.
    expect(adapter.health().state).toBe("running")

    // Send an events_api frame with a message event
    session.push({
      type: "events_api",
      envelope_id: "env-abc",
      accepts_response_payload: false,
      payload: {
        type: "event_callback",
        event: {
          type: "message",
          channel: "C01234567",
          user: "U0987654",
          text: "hello from slack",
          ts: "1600000000.000001",
          channel_type: "channel",
        },
        team_id: "T123",
        api_app_id: "A456",
      },
    })

    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    expect(emitted.length).toBeGreaterThanOrEqual(1)
    expect(emitted[0].platform).toBe("slack")
    expect(emitted[0].messageId).toBe("1600000000.000001")
  }, 15000)

  it("ACKs durable socket events and redeliveries while the first attachment is pending", async () => {
    const session = createFakeSocketModeSession()
    mockListen.mockImplementation(session.listenImpl)
    mockInvoke.mockResolvedValueOnce({
      status: 200,
      headers: {},
      body: JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link" }),
    })
    const adapter = makeAdapter()
    const { ctx } = makeCtx()
    const commit = Promise.withResolvers<void>()
    const download = Promise.withResolvers<void>()
    jest.mocked(enrichSlackInboundMedia).mockReturnValueOnce(download.promise)
    const acks = () =>
      mockInvoke.mock.calls
        .filter(([cmd]) => cmd === "connectors_ws_send")
        .map(([, args]) => JSON.parse(args.data).envelope_id)
    const registrations = jest.mocked(registerInboundAcceptanceHook).mock.calls
    ctx.emit = jest.fn(async (event: NormalizedInboundEvent) => {
      await commit.promise
      const hooks = registrations.find(([candidate]) => candidate === event)?.[1]
      hooks?.onAccepted?.()
      // Only the first durable insert runs the bus's post-acceptance work.
      if (registrations.length === 1) await hooks?.afterAccepted?.()
    })
    await adapter.start(ctx)
    try {
      await session.waitForListeners()
      for (const id of ["first", "duplicate"]) {
        session.push({
          type: "events_api",
          envelope_id: id,
          payload: {
            type: "event_callback",
            event: {
              type: "message",
              channel: "C1",
              user: "U1",
              ts: "1600000000.000001",
              files: [{ mimetype: "image/png", url_private: "https://files.slack.com/image" }],
            },
          },
        })
      }
      await waitFor(() => expect(ctx.emit).toHaveBeenCalledTimes(1))
      expect(enrichSlackInboundMedia).not.toHaveBeenCalled()
      expect(acks()).toEqual([])
      commit.resolve()
      await waitFor(() => expect(acks()).toEqual(["first", "duplicate"]))
      expect(enrichSlackInboundMedia).toHaveBeenCalledTimes(1)
    } finally {
      commit.resolve()
      download.resolve()
      await adapter.stop()
    }
  })

  it.each([true, false])(
    "reports webhook admission before processing finishes (committed=%s)",
    async (committed) => {
      const adapter = makeAdapter("events-api-webhook")
      const { ctx } = makeCtx()
      const processing = Promise.withResolvers<void>()
      ctx.emit = jest.fn(async () => {
        if (!committed) throw new Error("storage unavailable")
        jest.mocked(registerInboundAcceptanceHook).mock.calls[0][1].onAccepted?.()
        await processing.promise
      })
      await adapter.start(ctx)
      try {
        await waitFor(() => expect(mockListen).toHaveBeenCalled())
        mockListen.mock.calls[0][1]({
          payload: {
            _cognia_ingest_ack_id: "ack1",
            type: "event_callback",
            event: { type: "message", channel: "C1", user: "U1", text: "hello", ts: "1.1" },
          },
        })
        await waitFor(() =>
          expect(mockInvoke).toHaveBeenCalledWith("connectors_lark_callback_respond", {
            callbackId: "ack1",
            response: { ack: committed },
          })
        )
        expect(enrichSlackInboundMedia).not.toHaveBeenCalled()
        if (!committed) {
          jest.mocked(ctx.emit).mockResolvedValueOnce(undefined)
          mockListen.mock.calls[0][1]({
            payload: {
              _cognia_ingest_ack_id: "retry",
              type: "event_callback",
              event: { type: "message", channel: "C1", user: "U1", text: "hello", ts: "1.1" },
            },
          })
          await waitFor(() =>
            expect(mockInvoke).toHaveBeenCalledWith("connectors_lark_callback_respond", {
              callbackId: "retry",
              response: { ack: true },
            })
          )
        }
        if (committed) {
          const [event] = jest.mocked(registerInboundAcceptanceHook).mock.calls[0]
          const [, replay] = jest.mocked(getBus().registerInboundMediaEnricher).mock.calls[0]
          await replay({ ...event, channelData: { backfilled: true } })
          expect(enrichSlackInboundMedia).not.toHaveBeenCalled()
          await replay(event)
          expect(enrichSlackInboundMedia).toHaveBeenCalledWith(event, expect.any(Object))
        }
      } finally {
        processing.resolve()
        await adapter.stop()
      }
      expect(getBus().unregisterInboundMediaEnricher).toHaveBeenCalledWith(adapter.id)
    }
  )

  it("keeps edited attachments in the revision that the bus writes directly", async () => {
    const adapter = makeAdapter("events-api-webhook")
    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    try {
      await waitFor(() => expect(mockListen).toHaveBeenCalled())
      mockListen.mock.calls[0][1]({
        payload: {
          type: "event_callback",
          event: {
            type: "message",
            subtype: "message_changed",
            channel: "C1",
            ts: "1.2",
            message: {
              user: "U1",
              ts: "1.1",
              files: [{ mimetype: "image/png", url_private: "https://files.slack.com/image" }],
            },
          },
        },
      })
      await waitFor(() => expect(emitted).toHaveLength(1))
      expect(emitted[0].kind).toBe("edit")
      expect(enrichSlackInboundMedia).toHaveBeenCalledWith(emitted[0], expect.any(Object))
      expect(jest.mocked(enrichSlackInboundMedia).mock.invocationCallOrder[0]).toBeLessThan(
        jest.mocked(ctx.emit).mock.invocationCallOrder[0]
      )
    } finally {
      await adapter.stop()
    }
  })

  it("routes socket-mode interactive envelopes to the bus callback channel", async () => {
    const session = createFakeSocketModeSession()
    mockListen.mockImplementation(session.listenImpl)
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_ws_open") return "ws-handle-i"
      if (cmd === "connectors_ws_send") return undefined
      if (cmd === "connectors_ws_close") return undefined
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=i" }),
      }
    })

    const adapter = makeAdapter()
    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await session.waitForListeners()

    session.push({ type: "hello" })
    await new Promise((r) => setTimeout(r, 10))
    session.push({
      type: "interactive",
      envelope_id: "env-int-1",
      payload: {
        type: "block_actions",
        user: { id: "U777" },
        container: { channel_id: "C01", message_ts: "1600000009.000001" },
        actions: [{ action_id: "a2ui:s1:c1:go", type: "button", value: "go" }],
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    // Interactive payloads become bus callbacks — not message events.
    expect(emitted).toHaveLength(0)
    expect(mockDispatchCallback).toHaveBeenCalledTimes(1)
    expect(mockDispatchCallback.mock.calls[0][0]).toMatchObject({
      platform: "slack",
      triggerId: "a2ui:s1:c1:go",
      actionType: "button",
      value: "go",
    })
  }, 15000)

  it("routes socket-mode slash_commands as normalized inbound text events", async () => {
    const session = createFakeSocketModeSession()
    mockListen.mockImplementation(session.listenImpl)
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_ws_open") return "ws-handle-s"
      if (cmd === "connectors_ws_send") return undefined
      if (cmd === "connectors_ws_close") return undefined
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=s" }),
      }
    })

    const adapter = makeAdapter()
    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await session.waitForListeners()

    session.push({ type: "hello" })
    await new Promise((r) => setTimeout(r, 10))
    session.push({
      type: "slash_commands",
      envelope_id: "env-slash-1",
      payload: {
        command: "/cognia",
        text: "summarize this channel",
        channel_id: "C0SLASH",
        user_id: "U0SLASH",
        trigger_id: "trig-1",
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    expect(emitted).toHaveLength(1)
    expect(emitted[0].plainText).toBe("/cognia summarize this channel")
    expect(emitted[0].messageId).toBe("trig-1")
    expect(emitted[0].mentions.selfMentioned).toBe(true)
    expect(emitted[0].conversationKey).toBe("slack:sl-1:C0SLASH")
  }, 15000)

  it("routes verified webhook slash commands to the ordinary inbound pipeline", async () => {
    let handler: ((event: { payload: unknown }) => void) | undefined
    mockListen.mockImplementation(async (_eventName: string, callback: typeof handler) => {
      handler = callback
      return jest.fn()
    })
    const adapter = makeAdapter("events-api-webhook")
    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))
    handler!({
      payload: {
        type: "slash_command",
        command: "/cognia",
        text: "help me",
        channel_id: "C123",
        user_id: "U123",
        team_id: "T123",
        trigger_id: "trigger-1",
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      messageId: "trigger-1",
      plainText: "/cognia help me",
      mentions: { selfMentioned: true },
      conversationKey: "slack:sl-1:C123",
    })
    await adapter.stop()
  })

  it("routes webhook-delivered interactive payloads to handleInteractivePayload", async () => {
    let webhookHandler: ((event: { payload: unknown }) => void) | null = null
    mockListen.mockImplementation(async (eventName: string, handler: unknown) => {
      if (eventName === "connectors://webhook/sl-1") {
        webhookHandler = handler as (event: { payload: unknown }) => void
      }
      return jest.fn()
    })

    const adapter = makeAdapter("events-api-webhook")
    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await new Promise((r) => setTimeout(r, 10))
    expect(webhookHandler).not.toBeNull()

    // Interactive payload (decoded `payload=` JSON, emitted by Rust).
    webhookHandler!({
      payload: {
        type: "block_actions",
        user: { id: "U888" },
        container: { channel_id: "C02", message_ts: "1600000010.000001" },
        actions: [{ action_id: "a2ui:s2:c2:ok", type: "button", value: "ok" }],
      },
    })
    // Ordinary event envelope still parses as a message event.
    webhookHandler!({
      payload: {
        type: "event_callback",
        event: {
          type: "message",
          channel: "C02",
          user: "U888",
          text: "via webhook",
          ts: "1600000011.000001",
          channel_type: "channel",
        },
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    expect(mockDispatchCallback).toHaveBeenCalledTimes(1)
    expect(mockDispatchCallback.mock.calls[0][0]).toMatchObject({
      triggerId: "a2ui:s2:c2:ok",
      actionType: "button",
    })
    expect(emitted).toHaveLength(1)
    expect(emitted[0].plainText).toBe("via webhook")
  }, 15000)

  it("send() calls chat.postMessage with botToken", async () => {
    mockInvoke.mockResolvedValue(makeSendOkResp("1234.5678"))

    const adapter = makeAdapter()
    const req = {
      conversationRef: {
        platform: "slack" as const,
        adapterId: "sl-1",
        channelId: "C01CHANNEL",
      },
      segments: [{ type: "text" as const, text: "Hello Slack" }],
      metadata: { idempotencyKey: "k1" },
    }

    const result = await adapter.send(req)
    expect(result.ok).toBe(true)
    // Composite "<channelId>:<ts>" so edit/delete/reactions can re-derive
    // the channel from the platform message id alone.
    expect(result.platformMessageId).toBe("C01CHANNEL:1234.5678")

    const httpCalls = mockInvoke.mock.calls.filter(
      ([cmd]: [string]) => cmd === "connectors_http_request"
    )
    expect(httpCalls.length).toBeGreaterThan(0)
    const reqPayload = (
      httpCalls[0][1] as { req: { url: string; headers: Record<string, string> } }
    ).req
    expect(reqPayload.url).toContain("chat.postMessage")
    expect(reqPayload.headers["Authorization"]).toBe("Bearer xoxb-test-token")
  })

  it("send() posts every page of a message that exceeds the 50-block cap", async () => {
    // 120 markdown segments → 120 blocks → three messages. Before this, blocks
    // 51+ were sliced off before the request was even built, so the reply just
    // stopped mid-thought with no error anywhere.
    mockInvoke.mockResolvedValue(makeSendOkResp("1234.5678"))
    const adapter = makeAdapter()
    const segments = Array.from({ length: 120 }, (_, i) => ({
      type: "markdown" as const,
      md: `line ${i}`,
    }))

    const result = await adapter.send({
      conversationRef: { platform: "slack" as const, adapterId: "sl-1", channelId: "C01CHANNEL" },
      segments,
      metadata: { idempotencyKey: "k-pages" },
    })
    expect(result.ok).toBe(true)

    const posts = mockInvoke.mock.calls
      .filter(([cmd]: [string]) => cmd === "connectors_http_request")
      .map(([, args]: [string, { req: { url: string; body?: string } }]) => args.req)
      .filter((r) => r.url.includes("chat.postMessage"))
    expect(posts).toHaveLength(3)

    const bodies = posts.map((r) => JSON.parse(r.body ?? "{}") as Record<string, unknown>)
    expect((bodies[0].blocks as unknown[]).length).toBe(50)
    expect((bodies[1].blocks as unknown[]).length).toBe(50)
    expect((bodies[2].blocks as unknown[]).length).toBe(20)
    // Nothing is lost: every block is delivered exactly once.
    expect(bodies.reduce((n, b) => n + (b.blocks as unknown[]).length, 0)).toBe(120)

    // Continuations are threaded under the first message so a long answer stays
    // together instead of being scattered down the channel.
    expect(bodies[0].thread_ts).toBeUndefined()
    expect(bodies[1].thread_ts).toBe("1234.5678")
    expect(bodies[2].thread_ts).toBe("1234.5678")

    // Every page carries its own top-level text — that is what Slack reads to
    // screen readers and shows in notifications.
    expect(typeof bodies[0].text).toBe("string")
    expect(bodies[1].text).toBe("(continued 2/3)")
    expect(bodies[2].text).toBe("(continued 3/3)")

    // The id still identifies the FIRST message, so edit/delete/reactions keep
    // working exactly as before.
    expect(result.platformMessageId).toBe("C01CHANNEL:1234.5678")
  }, 15000)

  it("resumes a split message after a rate limit under the original thread", async () => {
    const sent: Array<{ thread_ts?: string }> = []
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd !== "connectors_http_request") return undefined
      sent.push(JSON.parse((args as { req: { body: string } }).req.body))
      return sent.length === 2 ? makeErrResp(429, "ratelimited") : makeSendOkResp("1234.5678")
    })
    const adapter = makeAdapter()
    const req = {
      conversationRef: { platform: "slack" as const, adapterId: "sl-1", channelId: "C01CHANNEL" },
      segments: Array.from({ length: 60 }, (_, i) => ({
        type: "markdown" as const,
        md: `line ${i}`,
      })),
      metadata: { idempotencyKey: "rate-test" },
    }
    const parts: Array<{ id?: string }> = []
    const onPartDelivered = async (part: { id?: string }) => {
      parts.push(part)
    }
    expect((await adapter.send(req, { onPartDelivered })).error?.retryable).toBe(true)
    expect(parts).toEqual([{ id: "C01CHANNEL:1234.5678" }])
    expect(await adapter.send(req, { deliveredParts: [...parts], onPartDelivered })).toMatchObject({
      ok: true,
      platformMessageId: "C01CHANNEL:1234.5678",
    })
    expect(sent.map((page) => page.thread_ts)).toEqual([undefined, "1234.5678", "1234.5678"])
    expect(parts).toHaveLength(2)
  })

  it("send() reports a partial delivery when a continuation page fails", async () => {
    // Pages already posted cannot be recalled, so claiming success would hide a
    // truncated answer and claiming a clean failure would let a retry post the
    // first pages twice.
    let call = 0
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "connectors_http_request") return undefined
      call += 1
      return call === 1 ? makeSendOkResp("1234.5678") : makeErrResp(200, "channel_not_found")
    })
    const adapter = makeAdapter()
    const segments = Array.from({ length: 60 }, (_, i) => ({
      type: "markdown" as const,
      md: `line ${i}`,
    }))

    const result = await adapter.send({
      conversationRef: { platform: "slack" as const, adapterId: "sl-1", channelId: "C01CHANNEL" },
      segments,
      metadata: { idempotencyKey: "k-partial" },
    })

    expect(result.ok).toBe(false)
    // The first page's id is still reported, so the delivered part is traceable.
    expect(result.platformMessageId).toBe("C01CHANNEL:1234.5678")
    expect(result.error?.message).toMatch(/split into 2 parts; 1 were delivered/)
  }, 15000)

  it("keeps the confirmed pages when a later page is accepted without a ts", async () => {
    const threads: Array<string | undefined> = []
    let confirm = false
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd !== "connectors_http_request") return undefined
      threads.push(JSON.parse((args as { req: { body: string } }).req.body).thread_ts)
      return threads.length === 1 || confirm
        ? makeSendOkResp("1234.5678")
        : { status: 200, headers: {}, body: "" }
    })
    const req = {
      conversationRef: { platform: "slack" as const, adapterId: "sl-1", channelId: "C01CHANNEL" },
      segments: Array.from({ length: 60 }, (_, i) => ({
        type: "markdown" as const,
        md: `line ${i}`,
      })),
      metadata: { idempotencyKey: "k-unconfirmed" },
    }
    const parts: Array<{ id?: string }> = []
    const onPartDelivered = async (part: { id?: string }) => {
      parts.push(part)
    }
    expect(await makeAdapter().send(req, { onPartDelivered })).toMatchObject({
      ok: false,
      platformMessageId: "C01CHANNEL:1234.5678",
      error: { code: "delivery_unknown", retryable: false },
    })
    expect(parts).toEqual([{ id: "C01CHANNEL:1234.5678" }])

    confirm = true
    expect(
      (await makeAdapter().send(req, { deliveredParts: [...parts], onPartDelivered })).ok
    ).toBe(true)
    // The first page went out once; only the unconfirmed one is sent again.
    expect(threads).toEqual([undefined, "1234.5678", "1234.5678"])
  })

  it("send() returns error result when API returns 4xx", async () => {
    mockInvoke.mockResolvedValue(makeErrResp(200, "channel_not_found"))

    const adapter = makeAdapter()
    const req = {
      conversationRef: {
        platform: "slack" as const,
        adapterId: "sl-1",
        channelId: "INVALID",
      },
      segments: [{ type: "text" as const, text: "fail" }],
      metadata: { idempotencyKey: "k-err" },
    }

    // The mock returns ok:false which triggers the error path
    const result = await adapter.send(req)
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain("channel_not_found")
    // Permanent Slack error — must NOT retry forever.
    expect(result.error?.code).toBe("platform_4xx")
    expect(result.error?.retryable).toBe(false)
  })

  describe("send() error classification", () => {
    const req = {
      conversationRef: {
        platform: "slack" as const,
        adapterId: "sl-1",
        channelId: "C01",
      },
      segments: [{ type: "text" as const, text: "x" }],
      metadata: { idempotencyKey: "k-class" },
    }

    it.each(["", '{"ok":tr', "{}", '{"ok":true}', '{"ok":true,"ts":""}', "null"])(
      "never counts a 2xx without a message ts as sent or edited (%j)",
      async (body) => {
        mockInvoke.mockResolvedValue({ status: 200, headers: {}, body })
        const unknown = { ok: false, error: { code: "delivery_unknown", retryable: false } }
        expect(await makeAdapter().send(req)).toMatchObject(unknown)
        expect(await makeAdapter().edit!("C01:1.2", req)).toMatchObject(unknown)
      }
    )

    it("keeps operations whose answer carries no message working", async () => {
      mockInvoke.mockResolvedValue({ status: 200, headers: {}, body: '{"ok":true}' })
      const adapter = makeAdapter()
      await expect(adapter.delete!("C01:1.2")).resolves.toBeUndefined()
      await expect(adapter.addReaction!("C01:1.2", ":eyes:")).resolves.toEqual({
        reactionId: "eyes",
      })
      await expect(adapter.removeReaction!("C01:1.2", "eyes")).resolves.toBeUndefined()
      await expect(adapter.pinMessage!("slack:sl-1:C01", "C01:1.2")).resolves.toBeUndefined()
    })

    it("maps invalid_auth to a non-retryable auth_failed", async () => {
      mockInvoke.mockResolvedValue(makeErrResp(200, "invalid_auth"))
      const result = await makeAdapter().send(req)
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe("auth_failed")
      expect(result.error?.retryable).toBe(false)
    })

    it.each(["msg_too_long", "is_archived", "restricted_action"])(
      "maps %s to a non-retryable platform_4xx",
      async (code) => {
        mockInvoke.mockResolvedValue(makeErrResp(200, code))
        const result = await makeAdapter().send(req)
        expect(result.error?.code).toBe("platform_4xx")
        expect(result.error?.retryable).toBe(false)
      }
    )

    it("maps missing_scope to a non-retryable auth_failed", async () => {
      mockInvoke.mockResolvedValue(makeErrResp(200, "missing_scope"))
      const result = await makeAdapter().send(req)
      expect(result.error?.code).toBe("auth_failed")
      expect(result.error?.retryable).toBe(false)
    })

    it("maps HTTP 429 to rate_limited honoring Retry-After", async () => {
      mockInvoke.mockResolvedValue({
        status: 429,
        headers: { "retry-after": "30" },
        body: JSON.stringify({ ok: false, error: "ratelimited" }),
      })
      const result = await makeAdapter().send(req)
      expect(result.error?.code).toBe("rate_limited")
      expect(result.error?.retryable).toBe(true)
      expect(result.error?.retryAfterMs).toBe(30_000)
    })

    it("keeps HTTP 5xx retryable as platform_5xx", async () => {
      mockInvoke.mockResolvedValue({ status: 502, headers: {}, body: "bad gateway" })
      const result = await makeAdapter().send(req)
      expect(result.error?.code).toBe("platform_5xx")
      expect(result.error?.retryable).toBe(true)
    })

    it("maps an all-empty request to a non-retryable validation error", async () => {
      const result = await makeAdapter().send({ ...req, segments: [] })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe("validation")
      expect(result.error?.retryable).toBe(false)
      const httpCalls = mockInvoke.mock.calls.filter(
        ([cmd]: [string]) => cmd === "connectors_http_request"
      )
      expect(httpCalls).toHaveLength(0)
    })
  })

  // ---------------------------------------------------------------------------
  // File uploads — files.getUploadURLExternal → byte POST → completeUploadExternal
  // ---------------------------------------------------------------------------

  describe("file uploads (external upload flow)", () => {
    const conversationRef = {
      platform: "slack" as const,
      adapterId: "sl-1",
      channelId: "C0UP",
      threadTs: "1600000000.000777",
    }

    /** Chronological list of upload-relevant calls: url or media-upload req. */
    function uploadCalls() {
      return mockInvoke.mock.calls
        .map(([cmd, args]: [string, Record<string, unknown>]) => {
          if (cmd === "connectors_media_upload") return { kind: "bytes", req: args.req }
          if (cmd === "connectors_http_request") {
            return { kind: "http", req: args.req as { url: string; body?: string } }
          }
          return null
        })
        .filter(Boolean) as Array<{
        kind: string
        req: { url?: string; body?: string } & Record<string, unknown>
      }>
    }

    function mockUploadApis(opts?: {
      openResp?: unknown
      bytesError?: string
      completeResp?: unknown
    }) {
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "connectors_media_upload") {
          if (opts?.bytesError) return Promise.reject(opts.bytesError)
          return ""
        }
        if (cmd === "connectors_http_request") {
          const url = (args as { req: { url: string } }).req.url
          if (url.includes("files.getUploadURLExternal")) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify(
                opts?.openResp ?? {
                  ok: true,
                  upload_url: "https://files.slack.com/upload/v1/CAFE01",
                  file_id: "F0EXAMPLE",
                }
              ),
            }
          }
          if (url.includes("files.completeUploadExternal")) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify(
                opts?.completeResp ?? { ok: true, files: [{ id: "F0EXAMPLE" }] }
              ),
            }
          }
          return makeSendOkResp("9999.0001")
        }
        return undefined
      })
    }

    const localFileSegment = {
      type: "file" as const,
      url: "file:///tmp/report%20final.pdf",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1234,
    }

    it.each([
      { threadId: "1600000000.000888" },
      { replyTo: { messageId: "C0UP:1600000000.000888" } },
    ])("shares local attachments into the requested thread %j", async (routing) => {
      mockUploadApis()
      const result = await makeAdapter().send({
        conversationRef: { ...conversationRef, threadTs: undefined },
        ...routing,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "upload-thread" },
      })
      expect(result.ok).toBe(true)
      const complete = uploadCalls().find((call) =>
        call.req.url?.includes("files.completeUploadExternal")
      )!
      expect(JSON.parse(complete.req.body as string).thread_ts).toBe("1600000000.000888")
    })

    it("retries files from the first unconfirmed attachment", async () => {
      mockUploadApis()
      const send = mockInvoke.getMockImplementation()!
      let complete = 0
      mockInvoke.mockImplementation(async (cmd, args) => {
        if (args?.req?.url?.includes("files.completeUploadExternal") && ++complete === 2)
          return makeErrResp(429, "ratelimited")
        return send(cmd, args)
      })
      const adapter = makeAdapter()
      const parts: Array<{ id?: string }> = []
      const onPartDelivered = async (part: { id?: string }) => {
        parts.push(part)
      }
      const req = {
        conversationRef,
        segments: [localFileSegment, { ...localFileSegment, url: "file:///tmp/b.pdf" }],
        metadata: { idempotencyKey: "files" },
      }
      expect((await adapter.send(req, { onPartDelivered })).error?.retryable).toBe(true)
      expect(parts).toEqual([{ id: "F0EXAMPLE" }])
      expect((await adapter.send(req, { deliveredParts: [...parts], onPartDelivered })).ok).toBe(
        true
      )
      expect(parts).toHaveLength(2)
      expect(complete).toBe(3)
    })

    it("uploads inline image bytes with their decoded byte length", async () => {
      mockUploadApis()
      const url = "data:image/png;base64,AQID"
      const result = await makeAdapter().send({
        conversationRef,
        segments: [{ type: "image", url, alt: "original.png", mimeType: "image/png" }],
        metadata: { idempotencyKey: "inline" },
      })
      expect(result.ok).toBe(true)
      const calls = uploadCalls()
      const open = new URL(calls[0].req.url as string)
      expect(open.searchParams.get("length")).toBe("3")
      expect(calls[1].req).toMatchObject({ sourceUrl: url, contentType: "image/png" })
      expect(calls[1].req.localPath).toBeUndefined()
    })

    it("happy path: 3 calls in order with the documented params, no chat.postMessage", async () => {
      mockUploadApis()
      const result = await makeAdapter().send({
        conversationRef,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "k-up1" },
      })

      expect(result.ok).toBe(true)
      // completeUploadExternal with channel_id already shared the file —
      // there is no chat.postMessage and thus no message ts.
      expect(result.platformMessageId).toBeUndefined()

      const calls = uploadCalls()
      expect(calls).toHaveLength(3)

      // Step 1 — files.getUploadURLExternal with required filename + length.
      const open = new URL(calls[0].req.url as string)
      expect(open.pathname).toContain("files.getUploadURLExternal")
      expect(open.searchParams.get("filename")).toBe("report.pdf")
      expect(open.searchParams.get("length")).toBe("1234")

      // Step 2 — raw bytes POSTed to upload_url via the media-upload command.
      expect(calls[1].kind).toBe("bytes")
      expect(calls[1].req).toEqual({
        uploadUrl: "https://files.slack.com/upload/v1/CAFE01",
        contentType: "application/pdf",
        localPath: "/tmp/report final.pdf",
      })

      // Step 3 — files.completeUploadExternal with files:[{id,title}] +
      // channel_id + thread_ts share.
      expect(calls[2].req.url).toContain("files.completeUploadExternal")
      expect(JSON.parse(calls[2].req.body as string)).toEqual({
        files: [{ id: "F0EXAMPLE", title: "report.pdf" }],
        channel_id: "C0UP",
        thread_ts: "1600000000.000777",
      })

      const postMessageCalls = mockInvoke.mock.calls.filter(
        ([cmd, args]: [string, { req?: { url?: string } }]) =>
          cmd === "connectors_http_request" && args.req?.url?.includes("chat.postMessage")
      )
      expect(postMessageCalls).toHaveLength(0)
    })

    it("mixed text + local image: posts the message first, stats the image for length", async () => {
      mockUploadApis()
      mockStatFile.mockResolvedValue({ size: 777 })

      const result = await makeAdapter().send({
        conversationRef,
        segments: [
          { type: "text", text: "see attachment" },
          { type: "image", url: "file:///tmp/shot.png", alt: "screenshot" },
        ],
        metadata: { idempotencyKey: "k-up2" },
      })

      expect(result.ok).toBe(true)
      // The text message posted normally and carries the composite id.
      expect(result.platformMessageId).toBe("C0UP:9999.0001")
      expect(mockStatFile).toHaveBeenCalledWith("/tmp/shot.png")

      const calls = uploadCalls()
      // chat.postMessage FIRST, then the 3-step upload.
      expect(calls[0].req.url).toContain("chat.postMessage")
      const open = new URL(calls[1].req.url as string)
      expect(open.searchParams.get("length")).toBe("777")
      expect(open.searchParams.get("filename")).toBe("screenshot")
      expect(calls[2].kind).toBe("bytes")
      expect(calls[3].req.url).toContain("files.completeUploadExternal")
    })

    it("remote http(s) file sources keep the link-block passthrough (no upload calls)", async () => {
      mockUploadApis()
      const result = await makeAdapter().send({
        conversationRef,
        segments: [
          {
            type: "file",
            url: "https://example.com/report.pdf",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1234,
          },
        ],
        metadata: { idempotencyKey: "k-up3" },
      })
      expect(result.ok).toBe(true)
      const urls = uploadCalls().map((c) => c.req.url ?? "media-upload")
      expect(urls).toHaveLength(1)
      expect(urls[0]).toContain("chat.postMessage")
    })

    it("treats the upload_url's plain-text response ('OK - N') parse error as success", async () => {
      // The shared Rust command checks HTTP status < 400 BEFORE parsing the
      // body for Matrix's content_uri, so this error implies a successful POST.
      mockUploadApis({
        bytesError: "media upload response is not JSON: expected value; body=OK - 1234",
      })
      const result = await makeAdapter().send({
        conversationRef,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "k-up4" },
      })
      expect(result.ok).toBe(true)
      expect(uploadCalls().map((c) => c.req.url ?? "bytes")).toEqual([
        expect.stringContaining("files.getUploadURLExternal"),
        "bytes",
        expect.stringContaining("files.completeUploadExternal"),
      ])
    })

    it("step-1 failure: file_upload_size_restricted → non-retryable validation", async () => {
      mockUploadApis({ openResp: { ok: false, error: "file_upload_size_restricted" } })
      const result = await makeAdapter().send({
        conversationRef,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "k-up5" },
      })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe("validation")
      expect(result.error?.retryable).toBe(false)
      // Never reached the byte POST.
      expect(uploadCalls().some((c) => c.kind === "bytes")).toBe(false)
    })

    it("step-2 failure: Rust byte-cap rejection → non-retryable validation", async () => {
      mockUploadApis({
        bytesError: "source media is 999999999 bytes, exceeding the 104857600-byte upload cap",
      })
      const result = await makeAdapter().send({
        conversationRef,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "k-up6" },
      })
      expect(result.error?.code).toBe("validation")
      expect(result.error?.retryable).toBe(false)
    })

    it("step-2 failure: HTTP 413 from upload_url → validation; HTTP 500 → retryable platform_5xx", async () => {
      mockUploadApis({ bytesError: "media upload HTTP 413: payload too large" })
      const tooLarge = await makeAdapter().send({
        conversationRef,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "k-up7" },
      })
      expect(tooLarge.error?.code).toBe("validation")
      expect(tooLarge.error?.retryable).toBe(false)

      mockUploadApis({ bytesError: "media upload HTTP 500: boom" })
      const transient = await makeAdapter().send({
        conversationRef,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "k-up8" },
      })
      expect(transient.error?.code).toBe("platform_5xx")
      expect(transient.error?.retryable).toBe(true)
    })

    it("step-3 failure: channel_not_found from completeUploadExternal → platform_4xx", async () => {
      mockUploadApis({ completeResp: { ok: false, error: "channel_not_found" } })
      const result = await makeAdapter().send({
        conversationRef,
        segments: [localFileSegment],
        metadata: { idempotencyKey: "k-up9" },
      })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe("platform_4xx")
      expect(result.error?.retryable).toBe(false)
    })

    it.each([{}, { ok: true }, { ok: true, files: [] }, { ok: true, files: [{ id: "F_OTHER" }] }])(
      "step-3 answer that does not name the file is not a delivery (%j)",
      async (completeResp) => {
        mockUploadApis({ completeResp })
        const parts: unknown[] = []
        const result = await makeAdapter().send(
          {
            conversationRef,
            segments: [{ type: "text", text: "see file" }, localFileSegment],
            metadata: { idempotencyKey: "k-up-unconfirmed" },
          },
          { onPartDelivered: async (part) => void parts.push(part) }
        )
        expect(result).toMatchObject({
          ok: false,
          platformMessageId: "C0UP:9999.0001",
          error: { code: "delivery_unknown", retryable: false },
        })
        expect(parts).toEqual([{ id: "C0UP:9999.0001" }])
      }
    )

    it("unknown byte size (stat fails) → non-retryable validation naming `length`", async () => {
      mockUploadApis()
      mockStatFile.mockRejectedValue(new Error("scope denied"))
      const result = await makeAdapter().send({
        conversationRef,
        segments: [{ type: "image", url: "file:///tmp/unknown.png" }],
        metadata: { idempotencyKey: "k-up10" },
      })
      expect(result.error?.code).toBe("validation")
      expect(result.error?.message).toMatch(/length/)
    })

    it("uploadFile() uploads privately (no channel_id) and returns the file_id", async () => {
      mockUploadApis()
      const ref = await makeAdapter().uploadFile!({
        url: "file:///tmp/a.png",
        name: "a.png",
        mimeType: "image/png",
        sizeBytes: 10,
      })
      expect(ref).toEqual({ localUrl: "file:///tmp/a.png", remoteRef: "F0EXAMPLE" })
      const complete = uploadCalls().find((c) =>
        (c.req.url ?? "").includes("files.completeUploadExternal")
      )
      expect(JSON.parse(complete!.req.body as string)).toEqual({
        files: [{ id: "F0EXAMPLE", title: "a.png" }],
      })
    })
  })

  it("setTyping() is a no-op (returns without calling API)", async () => {
    const adapter = makeAdapter()
    await adapter.setTyping!("slack:sl-1:C01", true)
    await adapter.setTyping!("slack:sl-1:C01", false)

    const httpCalls = mockInvoke.mock.calls.filter(
      ([cmd]: [string]) => cmd === "connectors_http_request"
    )
    expect(httpCalls).toHaveLength(0)
  })

  // -------------------------------------------------------------------------
  // setSuggestedPrompts — assistant-thread escape hatch (plugins / workflows
  // drive it via `bus.listAdapters().find(...).setSuggestedPrompts(...)`).
  // -------------------------------------------------------------------------

  describe("presence", () => {
    function httpCalls() {
      return mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === "connectors_http_request")
    }

    it("setPresenceStatus posts users.profile.set with the user token", async () => {
      const adapter = createSlackAdapter({
        id: "sl-1",
        displayName: "Bot",
        botToken: async () => "xoxb-test-token",
        signingSecret: async () => "secret",
        userToken: async () => "xoxp-user-token",
        selfId: "UBOT123",
        transport: "socket-mode",
      })
      await adapter.setPresenceStatus!({ text: "AI 1.2M $3.4", expiresAt: 1_800_000_000_000 })
      const [, args] = httpCalls()[0]
      const req = (args as { req: { url: string; headers: Record<string, string>; body: string } })
        .req
      expect(req.url).toContain("users.profile.set")
      expect(req.headers.Authorization).toBe("Bearer xoxp-user-token")
      const body = JSON.parse(req.body) as {
        profile: { status_text: string; status_expiration: number }
      }
      expect(body.profile.status_text).toBe("AI 1.2M $3.4")
      expect(body.profile.status_expiration).toBe(1_800_000_000)
    })

    it("rejects an over-limit status instead of truncating its content", async () => {
      const adapter = createSlackAdapter({
        id: "sl-1",
        displayName: "Bot",
        botToken: async () => "bot",
        signingSecret: async () => "secret",
        userToken: async () => "user",
        selfId: "UBOT123",
        transport: "socket-mode",
      })
      await expect(adapter.setPresenceStatus!({ text: "x".repeat(101) })).rejects.toThrow(/100/)
      expect(httpCalls()).toHaveLength(0)
    })

    it("clears both status text and emoji when clearing presence", async () => {
      const adapter = createSlackAdapter({
        id: "sl-1",
        displayName: "Bot",
        botToken: async () => "bot",
        signingSecret: async () => "secret",
        userToken: async () => "user",
        selfId: "UBOT123",
        transport: "socket-mode",
      })
      await adapter.setPresenceStatus!({ text: "" })
      const body = JSON.parse((httpCalls()[0][1] as { req: { body: string } }).req.body)
      expect(body.profile).toEqual({ status_text: "", status_emoji: "", status_expiration: 0 })
    })

    it("setPresenceStatus throws without a user token", async () => {
      const adapter = makeAdapter()
      await expect(adapter.setPresenceStatus!({ text: "AI" })).rejects.toThrow(/user token/)
      expect(httpCalls()).toHaveLength(0)
    })

    it("pinMessage posts pins.add with channel + timestamp", async () => {
      const adapter = makeAdapter()
      await adapter.pinMessage!("slack:sl-1:C01", "1600000000.000100")
      const [, args] = httpCalls()[0]
      const req = (args as { req: { url: string; body: string } }).req
      expect(req.url).toContain("pins.add")
      expect(JSON.parse(req.body)).toEqual({ channel: "C01", timestamp: "1600000000.000100" })
    })
  })

  describe("setSuggestedPrompts", () => {
    type WithSuggested = ReturnType<typeof createSlackAdapter> & {
      setSuggestedPrompts: (
        conversationKey: string,
        prompts: Array<{ title: string; message: string }>,
        title?: string
      ) => Promise<void>
    }

    function makeAssistantAdapter() {
      return createSlackAdapter({
        id: "sl-1",
        displayName: "Assistant Bot",
        botToken: async () => "xoxb-test-token",
        appToken: async () => "xapp-test-token",
        signingSecret: async () => "signing-secret",
        selfId: "UBOT123",
        transport: "socket-mode",
        assistantAppEnabled: true,
      }) as WithSuggested
    }

    const prompts = [{ title: "Summarise", message: "Summarise this thread" }]

    function httpCalls() {
      return mockInvoke.mock.calls.filter(([cmd]: [string]) => cmd === "connectors_http_request")
    }

    it("is a no-op when assistantAppEnabled is false", async () => {
      const adapter = makeAdapter() as WithSuggested
      await adapter.setSuggestedPrompts("slack:sl-1:C01:1600000000.000100", prompts)
      expect(httpCalls()).toHaveLength(0)
    })

    it("is a no-op when the conversation has no thread_ts", async () => {
      const adapter = makeAssistantAdapter()
      await adapter.setSuggestedPrompts("slack:sl-1:C01", prompts)
      expect(httpCalls()).toHaveLength(0)
    })

    it("POSTs assistant.threads.setSuggestedPrompts for an assistant thread", async () => {
      const adapter = makeAssistantAdapter()
      await adapter.setSuggestedPrompts("slack:sl-1:C01:1600000000.000100", prompts, "Try")

      const calls = httpCalls()
      expect(calls).toHaveLength(1)
      const reqPayload = (
        calls[0][1] as { req: { url: string; headers: Record<string, string>; body?: string } }
      ).req
      expect(reqPayload.url).toContain("assistant.threads.setSuggestedPrompts")
      expect(reqPayload.headers["Authorization"]).toBe("Bearer xoxb-test-token")
      const body = JSON.parse(reqPayload.body ?? "{}") as Record<string, unknown>
      expect(body.channel_id).toBe("C01")
      expect(body.thread_ts).toBe("1600000000.000100")
      expect(body.prompts).toEqual(prompts)
      expect(body.title).toBe("Try")
    })
  })

  it("fetchHistory() calls conversations.history and yields parsed messages", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd !== "connectors_http_request") return undefined
      const req = (args as { req: { url: string } }).req
      if (req.url.includes("conversations.history")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            messages: [
              {
                type: "message",
                user: "U123",
                text: "from history",
                ts: "1700000000.000001",
                channel_type: "channel",
              },
            ],
            response_metadata: { next_cursor: "" },
          }),
        }
      }
      return makeSendOkResp()
    })

    const adapter = makeAdapter()
    const events: NormalizedInboundEvent[] = []
    for await (const evt of adapter.fetchHistory!("slack:sl-1:C01", {
      before: "1700000001.000000",
      after: "1699999999.000000",
    })) {
      events.push(evt)
    }
    expect(events).toHaveLength(1)
    expect(events[0].messageId).toBe("1700000000.000001")
    expect(events[0].plainText).toBe("from history")

    const historyCall = mockInvoke.mock.calls.find(
      ([cmd, args]: [string, { req?: { url?: string } }]) =>
        cmd === "connectors_http_request" && args.req?.url?.includes("conversations.history")
    )
    expect(historyCall).toBeDefined()
    const url = new URL((historyCall![1] as { req: { url: string } }).req.url)
    expect(url.searchParams.get("channel")).toBe("C01")
    expect(url.searchParams.get("limit")).toBe("200")
    expect(url.searchParams.get("latest")).toBe("1700000001.000000")
    expect(url.searchParams.get("oldest")).toBe("1699999999.000000")
  })

  describe("fetchHistory() in a thread", () => {
    const root = 1700000000
    const ts = (n: number) => `${root + n}.000100`
    const key = `slack:sl-1:C01:${ts(0)}`

    /** `conversations.replies`: root first, then earliest replies first, forward cursors. */
    function mockReplies(count: number, pageSize: number) {
      const all = Array.from({ length: count + 1 }, (_, n) => ({
        type: "message",
        user: "U1",
        text: `reply ${n}`,
        ts: ts(n),
        thread_ts: ts(0),
      }))
      const calls: URL[] = []
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd !== "connectors_http_request") return undefined
        const url = new URL((args as { req: { url: string } }).req.url)
        calls.push(url)
        const q = url.searchParams
        const items = all.filter(
          (m, n) =>
            n === 0 ||
            (Number(m.ts) < Number(q.get("latest") ?? Infinity) &&
              Number(m.ts) > Number(q.get("oldest") ?? 0))
        )
        const from = Number(q.get("cursor") ?? 0)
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
      return calls
    }

    async function read(historyOpts: { before?: string; after?: string; max?: number }) {
      const out: string[] = []
      for await (const event of makeAdapter().fetchHistory!(key, historyOpts))
        out.push(event.messageId)
      return out
    }

    it("yields the replies closest to the boundary, newest first, without the root", async () => {
      const calls = mockReplies(120, 15)
      expect(await read({ before: ts(100), max: 5 })).toEqual([99, 98, 97, 96, 95].map(ts))
      expect(calls).toHaveLength(7)
      expect(calls[0].searchParams.get("latest")).toBe(ts(100))
      expect(await read({ max: 2 })).toEqual([120, 119].map(ts))
      expect(await read({ before: ts(3), max: 50 })).toEqual([2, 1].map(ts))
    })

    it("fails instead of returning the oldest replies when the page cap ends the walk", async () => {
      mockReplies(160, 15)
      await expect(read({ before: ts(160), max: 50 })).rejects.toThrow(/historyMaxPages/)
    })

    it("reads forward from `after`, oldest first", async () => {
      mockReplies(120, 15)
      expect(await read({ after: ts(40), max: 3 })).toEqual([41, 42, 43].map(ts))
    })

    it.each(["", '{"ok":tr', '{"ok":true}'])(
      "does not take an unreadable page for the end of the history (%j)",
      async (body) => {
        mockInvoke.mockResolvedValue({ status: 200, headers: {}, body })
        await expect(read({ before: ts(9) })).rejects.toThrow(/without a message list/)
      }
    )
  })

  it("refreshCredentials() resolves without error", async () => {
    const adapter = makeAdapter()
    await expect(adapter.refreshCredentials!()).resolves.toBeUndefined()
  })
})

describe("messageRoute (ADR-0239)", () => {
  it("keeps a reply in the channel and places an edit by its composite id", async () => {
    const adapter = makeAdapter()
    const ref = { platform: "slack" as const, adapterId: "slack-1", channelId: "chan-1" }
    await expect(adapter.messageRoute!("chan-2:1.2", "reply", ref)).resolves.toBe("within")
    await expect(adapter.messageRoute!("chan-1:123.456", "edit", ref)).resolves.toBe("within")
    await expect(adapter.messageRoute!("123.456", "edit", ref)).resolves.toBe("within")
    await expect(adapter.messageRoute!("chan-2:123.456", "edit", ref)).resolves.toBe("elsewhere")
    await expect(
      adapter.messageRoute!("123.456", "edit", { platform: "slack", adapterId: "slack-1" })
    ).resolves.toBe("unknown")
  })
})
