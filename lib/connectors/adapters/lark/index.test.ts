/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { createHash } from "node:crypto"
import { loggers } from "@cognia/logging"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { getTenantToken } from "@/lib/auth-providers/feishu/auth"
jest.mock("@/lib/auth-providers/feishu/auth", () => {
  const actual = jest.requireActual("@/lib/auth-providers/feishu/auth")
  return { ...actual, getTenantToken: jest.fn(actual.getTenantToken) }
})

import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { createLarkAdapter, partitionLarkDeliveryBatches } from "./index"
import { normalizeLarkCardPresentation } from "./card-presentation"
import { connectorsLarkUserAuth } from "@/lib/connectors/tauri/commands"
import type {
  AdapterContext,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/index"
import type { ConnectorCallbackDecision } from "@cognia/plugin-contract/types/connectors/interaction"

import dmTextFixture from "./fixtures/dm-text.json"

jest.mock("@/lib/connectors/bus", () => ({
  getBus: () => ({
    dispatchConnectorCallback: mockDispatchCallback,
    recoverActiveConversationHistory: mockRecoverHistory,
  }),
  registerInboundAcceptanceHook: jest.fn(),
}))
const mockDispatchCallback = jest.fn()
const mockRecoverHistory = jest.fn(async () => ({
  conversations: 0,
  executed: 0,
  historyOnly: 0,
}))

const mockInvoke = invoke as jest.Mock
const mockListen = listen as jest.Mock

// The native auth owner is covered by keyring/RPC fixtures. Adapter tests keep
// their existing HTTP/keyring ports and supply its current lineage projection.
jest.mock("@/lib/connectors/tauri/commands", () => ({
  ...jest.requireActual("@/lib/connectors/tauri/commands"),
  connectorsLarkUserAuth: jest.fn(async () => ({
    configured: true,
    authorizationEpoch: "adapter-fixture",
    accessToken: "connected-user",
  })),
}))

// Inbound rich-media enrichment is exercised in its own suite
// (inbound-media.test.ts). Here we only assert the adapter WIRES it into the
// dispatch path — mock it to a no-op spy so no real download is attempted.
const mockEnrich = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./menu-actions", () => ({
  handleMenuUnknownKey: jest.fn(async () => undefined),
  handleMenuDisabledKey: jest.fn(async () => undefined),
  handleMenuLink: jest.fn(async () => undefined),
}))

jest.mock("./inbound-media", () => ({
  __esModule: true,
  enrichLarkInboundMedia: (...args: unknown[]) => mockEnrich(...args),
}))

// Registry seeding runs at adapter start. Its own behavior lives in
// principal/bootstrap.test.ts; here we only prove the adapter CALLS it, since
// an unwired bootstrap is exactly the failure this seam exists to prevent.
const mockBootstrap = jest.fn(async () => ({ status: "skipped", reason: "flag_off" }) as const)
jest.mock("@/lib/connectors/adapters/lark/principal/bootstrap", () => ({
  __esModule: true,
  bootstrapFeishuRegistry: (...args: unknown[]) => mockBootstrap(...(args as [])),
}))

const mockGetAdapterInstance = jest.fn(async (_id: string) => undefined as unknown)
const mockPatchAdapterInstanceSettings = jest.fn(async (_id: string, _patch: unknown) => undefined)
jest.mock("@/lib/db/adapter-instances", () => ({
  __esModule: true,
  getAdapterInstance: (id: string) => mockGetAdapterInstance(id),
  patchAdapterInstanceSettings: (id: string, patch: unknown) =>
    mockPatchAdapterInstanceSettings(id, patch),
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTatOkResp(token = "t-tat-test") {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify({ code: 0, tenant_access_token: token, expire: 7200 }),
  }
}

function makeSendOkResp() {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify({ code: 0, data: { message_id: "om_resp_001" } }),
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
    adapterId: "lark-test",
  }
  return { ctx, emitted }
}

function makeAdapter(
  transport: "webhook" | "long-connection" = "long-connection",
  replyInThread?: boolean
) {
  return createLarkAdapter({
    id: "lark-1",
    displayName: "My Lark Bot",
    appId: async () => "cli_app_001",
    appSecret: async () => "app-secret-001",
    verificationToken: async () => "verify-token-001",
    selfBotOpenId: "ou_bot_self_001",
    transport,
    replyInThread,
  })
}

// ---------------------------------------------------------------------------
// Fake long-connection WS session
// ---------------------------------------------------------------------------

function createFakeLongConnSession() {
  let messageHandler: ((event: { payload: string }) => void) | null = null
  let closeHandler: (() => void) | null = null
  let listenCallCount = 0
  let handlersResolve: () => void = () => {}
  const handlersReadyP = new Promise<void>((r) => {
    handlersResolve = r
  })

  const listenImpl = jest.fn().mockImplementation(async (eventName: string, handler: unknown) => {
    listenCallCount++
    if ((eventName as string).endsWith("/event")) {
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

describe("createLarkAdapter", () => {
  it("resolves a bot-verified p2p peer without reading a permission list", async () => {
    const urls: string[] = []
    mockInvoke.mockImplementation(async (cmd: string, args?: { req?: { url?: string } }) => {
      if (cmd !== "connectors_http_request") return undefined
      const url = args?.req?.url ?? ""
      urls.push(url)
      if (url.includes("tenant_access_token")) return makeTatOkResp()
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: url.includes("/chats/")
            ? { chat_mode: "p2p" }
            : { items: [{ sender: { id: "ou_peer", id_type: "open_id", sender_type: "user" } }] },
        }),
      }
    })
    const adapter = makeAdapter()
    await expect(adapter.resolvePersonalAudience!("lark:lark-1:oc_dm")).resolves.toEqual({
      kind: "person",
      person: { kind: "platform", platform: "lark", adapterId: "lark-1", remoteUserId: "ou_peer" },
    })
    expect(urls.some((url) => url.includes("/members"))).toBe(false)
    await expect(adapter.resolvePersonalAudience!("lark:other:oc_dm")).resolves.toMatchObject({
      kind: "unknown",
    })
  })
  it("does not advertise recipient-only bot cards for the send-as-user lane", () => {
    const value = createLarkAdapter({
      id: "user-bot",
      displayName: "User lane",
      appId: async () => "app",
      appSecret: async () => "secret",
      verificationToken: async () => "verify",
      selfBotOpenId: "ou_bot",
      transport: "webhook",
      sendAsUser: true,
    })
    expect(value.meta.capabilities).not.toContain("send.ephemeral")
  })
  it("separates outbound transport from message-history data at the token entry", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args: { req?: { url?: string } }) => {
      if (cmd !== "connectors_http_request") return undefined
      if (args.req?.url?.includes("tenant_access_token")) return makeTatOkResp()
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ code: 0, data: { message_id: "om_sent", items: [] } }),
      }
    })
    const token = jest.mocked(getTenantToken)
    token.mockClear()
    const adapter = makeAdapter()
    await adapter.addReaction!("om_sent", "OK")
    expect(token.mock.calls.map((call) => call[1])).toEqual(["transport"])
    token.mockClear()
    for await (const _event of adapter.fetchHistory!("lark:lark-1:oc_chat", {})) {
      /* empty history */
    }
    expect(token.mock.calls.map((call) => call[1])).toEqual(["service-data"])
  })

  it("uses configured card appearance in the real run presentation driver", async () => {
    const requests: Array<{ url: string; body?: string }> = []
    mockInvoke.mockImplementation(
      async (cmd: string, args: { req?: { url: string; body?: string } }) => {
        if (cmd !== "connectors_http_request") return undefined
        const req = args.req!
        requests.push(req)
        if (req.url.includes("tenant_access_token")) return makeTatOkResp()
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            code: 0,
            data: { card_id: "styled-card", message_id: "message" },
          }),
        }
      }
    )
    const adapter = createLarkAdapter({
      id: "lark-styled",
      displayName: "Styled",
      appId: async () => "cli_style",
      appSecret: async () => "secret",
      verificationToken: async () => "verify",
      selfBotOpenId: "ou_self",
      transport: "webhook",
      cardPresentation: normalizeLarkCardPresentation({ theme: "purple", processMode: "card" }),
    })
    await adapter.runPresentation!.open(
      {
        adapterId: "lark-styled",
        conversationKey: "chat",
        deliveryTarget: {
          address: {
            platform: "lark",
            adapterId: "lark-styled",
            conversationKey: "chat",
            scopeKind: "group",
            containerId: "oc_chat",
          },
          conversationRef: { platform: "lark", adapterId: "lark-styled", channelId: "oc_chat" },
          refreshedAt: 1,
        },
      },
      {
        runId: "run",
        kind: "agent-turn",
        title: "Task",
        status: "running",
        revision: 1,
        startedAt: 1,
        updatedAt: 1,
        progress: { completed: 0, total: 0, trustworthy: false },
        activeSteps: [],
        recentSteps: [],
        pendingSteps: [],
        pendingStepCount: 0,
        elapsedMs: 0,
        artifacts: [],
        allowedActions: [],
      }
    )
    expect(requests.some((req) => req.url.includes("message_cot"))).toBe(false)
    const create = requests.find((req) => req.url.endsWith("/cardkit/v1/cards"))!
    expect(JSON.parse(JSON.parse(create.body!).data).header.template).toBe("purple")
  })
  beforeEach(() => {
    ;(connectorsLarkUserAuth as jest.Mock).mockReset().mockImplementation(async (input) => ({
      configured: true,
      authorizationEpoch: "adapter-fixture",
      accessToken: await mockInvoke("connectors_keyring_get", {
        adapterId: input.adapterId,
        credential: "user_token",
      }),
    }))
    mockDispatchCallback.mockReset().mockResolvedValue("terminal")
    mockInvoke.mockReset()
    mockListen.mockReset()
    mockEnrich.mockClear()
    mockBootstrap.mockClear()
    mockGetAdapterInstance.mockReset()
    mockGetAdapterInstance.mockResolvedValue(undefined)
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_lark_ws_open") return "lark-ws-handle"
      if (cmd === "connectors_lark_ws_close") return undefined
      if (cmd === "connectors_http_request") return makeTatOkResp()
      return undefined
    })
    mockListen.mockResolvedValue(jest.fn())
  })

  it("exposes correct meta for long-connection", () => {
    const adapter = makeAdapter("long-connection")
    expect(adapter.id).toBe("lark-1")
    expect(adapter.meta.type).toBe("lark")
    expect(adapter.meta.displayName).toBe("My Lark Bot")
    expect(adapter.meta.version).toBe("0.1.0")
    expect(adapter.meta.transportModes).toContain("gateway")
    expect(adapter.meta.capabilities).toContain("send.text")
  })

  it("exposes webhook transport mode for webhook", () => {
    const adapter = makeAdapter("webhook")
    expect(adapter.meta.transportModes).toContain("webhook")
  })

  it("wires the five chat-management methods, paired with their capability flags (W2)", () => {
    const adapter = makeAdapter()
    // Methods present on the adapter surface…
    expect(typeof adapter.createChat).toBe("function")
    expect(typeof adapter.addChatMembers).toBe("function")
    expect(typeof adapter.removeChatMembers).toBe("function")
    expect(typeof adapter.updateChat).toBe("function")
    expect(typeof adapter.resolveContacts).toBe("function")
    // …and the paired flags declared in meta.capabilities.
    for (const cap of ["chat.create", "chat.members", "chat.update", "contact.resolve"]) {
      expect(adapter.meta.capabilities).toContain(cap)
    }
  })

  it("health() starts as 'starting'", () => {
    const adapter = makeAdapter()
    expect(adapter.health().state).toBe("starting")
  })

  // start() only proves credentials resolved — "running" needs evidence the
  // transport actually delivers (first envelope) or the API works (first
  // successful send). Previously health flipped to running immediately and
  // a bot whose long-conn never connected still reported healthy.
  it("health() stays 'starting' right after start() (no traffic yet)", async () => {
    const adapter = makeAdapter()
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    expect(adapter.health().state).toBe("starting")
    expect(adapter.health().reason).toBeUndefined()
    await adapter.stop()
  })

  it("seeds the Feishu principal registry at start with the adapter's own row", async () => {
    const row = {
      id: "lark-1",
      settings: { larkPrincipalRegistry: true },
      lastWhoamiResult: { botName: "b", appId: "cli_app_001", openId: "ou_bot", tenantKey: "tk_a" },
    }
    // Not `…Once`: the chat-surface sweep fires first and reads the same row.
    mockGetAdapterInstance.mockResolvedValue(row)
    const adapter = makeAdapter()
    const { ctx } = makeCtx()

    await adapter.start(ctx)
    // The call is fire-and-forget behind an async adapter-row read; let the
    // task queue drain rather than guessing a microtask count.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(mockBootstrap).toHaveBeenCalledWith({ adapterId: "lark-1", adapterRow: row })
    await adapter.stop()
  })

  it("registers Feishu's slash commands at start unless larkNativeSlash is off", async () => {
    const slashCalls = () =>
      mockInvoke.mock.calls.filter(
        ([cmd, args]: [string, { req?: { url?: string; method?: string } }]) =>
          cmd === "connectors_http_request" &&
          args.req?.url?.includes("/application/v7/app_slash_commands")
      )
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-slash")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ code: 0, data: { items: [], command_id: "c" } }),
      }
    })
    const drain = () => new Promise((resolve) => setTimeout(resolve, 0))

    mockGetAdapterInstance.mockResolvedValue({ id: "lark-1", settings: { larkNativeSlash: false } })
    const off = makeAdapter()
    await off.start(makeCtx().ctx)
    await drain()
    expect(slashCalls()).toHaveLength(0)
    await off.stop()

    mockGetAdapterInstance.mockResolvedValue({ id: "lark-1", settings: {} })
    const on = makeAdapter()
    await on.start(makeCtx().ctx)
    for (let i = 0; i < 20 && slashCalls().length < 2; i++) await drain()
    const [list, create] = slashCalls()
    expect(list[1].req.method).toBe("GET")
    expect(create[1].req.method).toBe("POST")
    await on.stop()

    // Turning larkNativeSlash OFF revokes previously managed commands via DELETE (F13).
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const req = (args as { req: { url: string; method?: string } }).req
      if (req.url.includes("tenant_access_token")) return makeTatOkResp("t-slash-del")
      if (req.method === "GET") {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            code: 0,
            data: {
              items: [
                { command_id: "c-help", command: "help" },
                { command_id: "c-custom", command: "deploy" },
              ],
            },
          }),
        }
      }
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, data: {} }) }
    })
    mockInvoke.mockClear()
    mockGetAdapterInstance.mockResolvedValue({
      id: "lark-1",
      settings: { larkNativeSlash: false, larkManagedSlashCommands: ["help"] },
    })
    const revoke = makeAdapter()
    await revoke.start(makeCtx().ctx)
    for (let i = 0; i < 20 && slashCalls().length < 2; i++) await drain()
    const methods = slashCalls().map(([, args]) => args.req?.method)
    expect(methods).toEqual(["GET", "DELETE"])
    expect(slashCalls()[1][1].req?.url).toContain("/c-help")
    await revoke.stop()
  })

  it("skips registry seeding when the adapter row is missing", async () => {
    mockGetAdapterInstance.mockResolvedValue(undefined)
    const adapter = makeAdapter()
    const { ctx } = makeCtx()

    await adapter.start(ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(mockBootstrap).not.toHaveBeenCalled()
    await adapter.stop()
  })

  it("health() flips to 'running' on the first inbound envelope", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_lark_ws_open") return "lark-ws-h"
      return undefined
    })

    const adapter = createLarkAdapter({
      id: "lark-health-evt",
      displayName: "Health Bot",
      appId: async () => "cli_health",
      appSecret: async () => "secret-health",
      verificationToken: async () => "token",
      selfBotOpenId: "ou_bot",
      transport: "long-connection",
    })
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    await session.waitForListeners()
    expect(adapter.health().state).toBe("starting")

    session.push({
      schema: "2.0",
      header: { event_id: "evt_h1", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_user_h" } },
        message: {
          message_id: "om_h1",
          chat_id: "oc_chat_h",
          chat_type: "p2p",
          message_type: "text",
          content: '{"text":"ping"}',
        },
      },
    })
    await new Promise((r) => setTimeout(r, 30))

    expect(adapter.health().state).toBe("running")
    expect(adapter.health().reason).toBeUndefined()
    expect(adapter.health().lastActivityAt).toBeDefined()
    await adapter.stop()
  }, 15000)

  it("health() goes 'degraded' with transport_error when the transport throws", async () => {
    // listen() rejecting makes the long-conn generator throw — the only
    // transport failure signal observable on the TS side (Rust owns the
    // per-cycle reconnect loop).
    mockListen.mockRejectedValue(new Error("tauri event bridge gone"))
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_lark_ws_open") return "lark-ws-broken"
      return undefined
    })
    const errorSpy = jest
      .spyOn((await import("@cognia/logging")).loggers.network, "error")
      .mockImplementation(() => {})
    try {
      const adapter = createLarkAdapter({
        id: "lark-health-deg",
        displayName: "Degraded Bot",
        appId: async () => "cli_deg",
        appSecret: async () => "secret-deg",
        verificationToken: async () => "token",
        selfBotOpenId: "ou_bot",
        transport: "long-connection",
      })
      const { ctx } = makeCtx()
      await adapter.start(ctx)
      await new Promise((r) => setTimeout(r, 30))
      expect(adapter.health().state).toBe("degraded")
      expect(adapter.health().reason).toBe("transport_error")
      await adapter.stop()
    } finally {
      errorSpy.mockRestore()
    }
  }, 15000)

  it("health() is 'down' after stop()", async () => {
    const adapter = makeAdapter()
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    await adapter.stop()
    expect(adapter.health().state).toBe("down")
  })

  it("start() skips adapters with empty appId/appSecret (no doomed reconnect loop)", async () => {
    const adapter = createLarkAdapter({
      id: "lark-empty",
      displayName: "Unconfigured Bot",
      appId: async () => "",
      appSecret: async () => "",
      verificationToken: async () => "",
      selfBotOpenId: "ou_bot",
      transport: "long-connection",
    })
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    // Give any (incorrectly-started) async transport loop a tick to fire.
    await new Promise((r) => setTimeout(r, 20))
    // Skipped cleanly: health is 'down' and the Rust WS open command never ran.
    expect(adapter.health().state).toBe("down")
    // The reason is surfaced to the UI so a "silent bot" is diagnosable.
    expect(adapter.health().reason).toBe("credentials_missing")
    const openCalls = mockInvoke.mock.calls.filter(
      ([cmd]: [string]) => cmd === "connectors_lark_ws_open"
    )
    expect(openCalls).toHaveLength(0)
  })

  it("start() skips (warns, never errors) when credential lookup throws", async () => {
    // A keyring read that throws (e.g. OS denies access to a not-yet-
    // configured adapter) must be handled as gracefully as empty creds:
    // health 'down', no Rust WS open, and a non-alarming warn — NOT a red
    // network ERROR that re-fires on every boot.
    const { loggers } = await import("@cognia/logging")
    const warnSpy = jest.spyOn(loggers.network, "warn").mockImplementation(() => {})
    const errorSpy = jest.spyOn(loggers.network, "error").mockImplementation(() => {})
    try {
      const adapter = createLarkAdapter({
        id: "lark-keyring-denied",
        displayName: "Keyring-Denied Bot",
        appId: async () => {
          throw new Error("keyring read failed: access denied")
        },
        appSecret: async () => "",
        verificationToken: async () => "",
        selfBotOpenId: "ou_bot",
        transport: "long-connection",
      })
      const { ctx } = makeCtx()
      await expect(adapter.start(ctx)).resolves.toBeUndefined()
      await new Promise((r) => setTimeout(r, 20))
      expect(adapter.health().state).toBe("down")
      expect(adapter.health().reason).toBe("credentials_unavailable")
      const openCalls = mockInvoke.mock.calls.filter(
        ([cmd]: [string]) => cmd === "connectors_lark_ws_open"
      )
      expect(openCalls).toHaveLength(0)
      expect(errorSpy).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledWith(
        "[lark] adapter skipped — credentials unavailable",
        expect.objectContaining({
          id: "lark-keyring-denied",
          reason: "keyring read failed: access denied",
        })
      )
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("logs a user opening the bot chat at debug, an unknown event at warn", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)
    mockInvoke.mockImplementation(async (cmd: string) =>
      cmd === "connectors_lark_ws_open" ? "lark-ws-info" : undefined
    )
    const { loggers } = await import("@cognia/logging")
    const warn = jest.spyOn(loggers.network, "warn").mockImplementation(() => {})
    const debug = jest.spyOn(loggers.network, "debug").mockImplementation(() => {})
    const adapter = makeAdapter()
    await adapter.start(makeCtx().ctx)
    await session.waitForListeners()

    for (const [eventId, eventType] of [
      ["evt_enter", "im.chat.access_event.bot_p2p_chat_entered_v1"],
      ["evt_odd", "im.something.new_v1"],
    ]) {
      session.push({
        schema: "2.0",
        header: { event_id: eventId, event_type: eventType },
        event: {},
      })
    }
    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    const unparsed = (spy: jest.SpyInstance) =>
      spy.mock.calls
        .filter(([message]) => message === "[lark] inbound envelope not parsed into an event")
        .map(([, fields]) => (fields as { eventType: string }).eventType)
    expect(unparsed(debug)).toEqual(["im.chat.access_event.bot_p2p_chat_entered_v1"])
    expect(unparsed(warn)).toEqual(["im.something.new_v1"])
    warn.mockRestore()
    debug.mockRestore()
  })

  it("dispatches later clicks and messages while an earlier callback is pending, and logs outcomes", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)
    let finish!: (outcome: "terminal") => void
    mockDispatchCallback.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    mockDispatchCallback.mockResolvedValueOnce("retry")
    const { loggers } = await import("@cognia/logging")
    const info = jest.spyOn(loggers.network, "info").mockImplementation(() => {})
    const adapter = makeAdapter()
    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await session.waitForListeners()
    try {
      for (const triggerId of ["first", "second"]) {
        session.push({
          schema: "2.0",
          header: { event_type: "card.action.trigger", event_id: triggerId },
          event: {
            operator: { open_id: "user" },
            action: { tag: "button", value: { actionId: triggerId, action: "approve" } },
          },
        })
      }
      session.push(dmTextFixture)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(mockDispatchCallback).toHaveBeenCalledTimes(2)
      expect(emitted).toHaveLength(1)
      expect(info).toHaveBeenCalledWith("[lark] callback dispatched", {
        adapterId: "lark-1",
        triggerId: "second",
        outcome: "retry",
      })
      finish("terminal")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(info).toHaveBeenCalledWith("[lark] callback dispatched", {
        adapterId: "lark-1",
        triggerId: "first",
        outcome: "terminal",
      })
    } finally {
      finish?.("terminal")
      await adapter.stop()
      info.mockRestore()
    }
  })

  describe.each(["webhook", "long-connection"] as const)("%s callback replies", (transport) => {
    beforeEach(() =>
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    )
    afterEach(() => jest.useRealTimers())

    async function startCallbackHarness() {
      let push!: (envelope: unknown) => void
      if (transport === "long-connection") {
        const session = createFakeLongConnSession()
        mockListen.mockImplementation(session.listenImpl)
        push = session.push
      } else {
        mockListen.mockImplementation(async (_name, listener) => {
          push = (envelope) => listener({ payload: envelope })
          return jest.fn()
        })
      }
      const adapter = makeAdapter(transport)
      await adapter.start(makeCtx().ctx)
      await jest.advanceTimersByTimeAsync(0)
      return {
        adapter,
        click(callbackId: string | undefined = "reply-1", event?: unknown) {
          push({
            schema: "2.0",
            header: { event_type: "card.action.trigger", event_id: "click-1" },
            _cognia_callback_id: callbackId,
            event: event ?? {
              operator: { open_id: "user", locale: "en_us" },
              action: { tag: "button", value: { actionId: "approve-tool", action: "approve" } },
            },
          })
        },
        replies: () =>
          mockInvoke.mock.calls.filter(([cmd]) => cmd === "connectors_lark_callback_respond"),
      }
    }

    it("responds once to the decision before the long handler finishes", async () => {
      let finish!: (outcome: string) => void
      mockDispatchCallback.mockImplementation((_event, { onDecision }) => {
        onDecision({ status: "accepted", kind: "tool_approve", decision: "allow" })
        onDecision({ status: "failed" })
        return new Promise((resolve) => {
          finish = resolve
        })
      })
      const harness = await startCallbackHarness()
      try {
        harness.click()
        await jest.advanceTimersByTimeAsync(0)
        expect(harness.replies()).toEqual([
          [
            "connectors_lark_callback_respond",
            {
              callbackId: "reply-1",
              response: {
                toast: {
                  type: "success",
                  content: "Approved",
                  i18n: { zh_cn: "已允许", en_us: "Approved" },
                },
              },
            },
          ],
        ])
        expect(mockDispatchCallback.mock.calls[0][0].raw).not.toHaveProperty("_cognia_callback_id")
        await jest.advanceTimersByTimeAsync(2_500)
        expect(harness.replies()).toHaveLength(1)
      } finally {
        finish?.("terminal")
        await harness.adapter.stop()
      }
    })

    it("requests redelivery after 2200ms and ignores late decisions", async () => {
      let decide!: (decision: ConnectorCallbackDecision) => void
      let finish!: (outcome: string) => void
      mockDispatchCallback.mockImplementation((_event, { onDecision }) => {
        decide = onDecision
        return new Promise((resolve) => {
          finish = resolve
        })
      })
      const harness = await startCallbackHarness()
      try {
        harness.click()
        await jest.advanceTimersByTimeAsync(2_199)
        expect(harness.replies()).toHaveLength(0)
        await jest.advanceTimersByTimeAsync(1)
        expect(harness.replies()).toEqual([
          [
            "connectors_lark_callback_respond",
            {
              callbackId: "reply-1",
              response: { _cognia_retry: true },
            },
          ],
        ])
        decide({ status: "accepted", kind: "generic" })
        finish("terminal")
        await jest.advanceTimersByTimeAsync(1_000)
        expect(harness.replies()).toHaveLength(1)
      } finally {
        finish?.("terminal")
        await harness.adapter.stop()
      }
    })

    it("does not invoke the response command without a callback id", async () => {
      mockDispatchCallback.mockImplementation(async (_event, { onDecision }) => {
        onDecision({ status: "accepted", kind: "generic" })
        return "terminal"
      })
      const harness = await startCallbackHarness()
      try {
        harness.click("")
        await jest.advanceTimersByTimeAsync(3_000)
        expect(mockDispatchCallback).toHaveBeenCalledTimes(1)
        expect(harness.replies()).toHaveLength(0)
      } finally {
        await harness.adapter.stop()
      }
    })

    it.each(["dispatch rejection", "invalid callback"])(
      "answers %s with one failure toast",
      async (mode) => {
        mockDispatchCallback.mockRejectedValue(new Error("routing failed"))
        const harness = await startCallbackHarness()
        try {
          harness.click("reply-1", mode === "invalid callback" ? {} : undefined)
          await jest.advanceTimersByTimeAsync(3_000)
          expect(harness.replies()).toHaveLength(1)
          expect(harness.replies()[0][1]).toMatchObject({
            callbackId: "reply-1",
            response: { toast: { type: "error" } },
          })
        } finally {
          await harness.adapter.stop()
        }
      }
    )

    it("sends _cognia_retry sentinel when bus returns retry without a terminal toast (A07)", async () => {
      mockDispatchCallback.mockResolvedValueOnce("retry")
      const harness = await startCallbackHarness()
      try {
        harness.click("reply-retry")
        await jest.advanceTimersByTimeAsync(10)
        expect(harness.replies()).toEqual([
          [
            "connectors_lark_callback_respond",
            {
              callbackId: "reply-retry",
              response: { _cognia_retry: true },
            },
          ],
        ])
      } finally {
        await harness.adapter.stop()
      }
    })
  })

  it("logs dispatch failures and malformed callback reasons without logging their payloads", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)
    mockDispatchCallback.mockRejectedValueOnce(new Error("dispatch failed"))
    const { loggers } = await import("@cognia/logging")
    const warn = jest.spyOn(loggers.network, "warn").mockImplementation(() => {})
    const adapter = makeAdapter()
    await adapter.start(makeCtx().ctx)
    await session.waitForListeners()
    try {
      const events = [
        {},
        { action: { tag: "button" } },
        { operator: { open_id: "user" }, action: { tag: "button", value: { actionId: "" } } },
        { operator: { open_id: "user" }, action: { tag: "button", value: { actionId: "valid" } } },
      ]
      for (const [index, event] of events.entries())
        session.push({
          schema: "2.0",
          header: { event_type: "card.action.trigger", event_id: String(index) },
          event: { ...event, privateText: "must not be logged" },
        })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(
        warn.mock.calls
          .filter(([message]) => message === "[lark] invalid interactive callback")
          .map(([, fields]) => fields)
      ).toEqual([
        { adapterId: "lark-1", eventId: "0", reason: "missing_action" },
        { adapterId: "lark-1", eventId: "1", reason: "missing_operator" },
        { adapterId: "lark-1", eventId: "2", reason: "missing_trigger_id" },
      ])
      expect(warn).toHaveBeenCalledWith("[lark] callback dispatch failed", {
        adapterId: "lark-1",
        triggerId: "valid",
        error: "dispatch failed",
      })
      expect(JSON.stringify(warn.mock.calls)).not.toContain("must not be logged")
    } finally {
      await adapter.stop()
      warn.mockRestore()
    }
  })

  it("start() is idempotent (second call is no-op)", async () => {
    const adapter = makeAdapter()
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    await adapter.start(ctx)
    expect(adapter.health().state).toBe("starting")
    // Exactly one transport open despite two start() calls.
    const openCalls = mockInvoke.mock.calls.filter(
      ([cmd]: [string]) => cmd === "connectors_lark_ws_open"
    )
    expect(openCalls.length).toBeLessThanOrEqual(1)
    await adapter.stop()
  })

  it("start() drives long-connection events and emits parsed events", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)

    mockInvoke.mockImplementation(async (cmd: string) => {
      // The long-connection handshake + protobuf framing now live in Rust; the
      // TS side only opens a handle and listens on the lark-ws event channel.
      if (cmd === "connectors_lark_ws_open") return "lark-ws-x"
      if (cmd === "connectors_lark_ws_close") return undefined
      return undefined
    })

    const adapter = createLarkAdapter({
      id: "lark-evt",
      displayName: "Event Test Bot",
      appId: async () => "cli_app_evt",
      appSecret: async () => "secret-evt",
      verificationToken: async () => "token-evt",
      selfBotOpenId: "ou_bot_evt",
      transport: "long-connection",
    })

    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)

    await session.waitForListeners()

    session.push({
      schema: "2.0",
      header: { event_id: "evt_001", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_user_001" } },
        message: {
          message_id: "om_evt_001",
          chat_id: "oc_chat_001",
          chat_type: "p2p",
          message_type: "text",
          content: '{"text":"hello from lark"}',
          create_time: "1714900000000",
        },
      },
    })

    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    expect(emitted.length).toBeGreaterThanOrEqual(1)
    expect(emitted[0].platform).toBe("lark")
    expect(emitted[0].messageId).toBe("om_evt_001")
  }, 15000)

  it("runs inbound rich-media enrichment on the emitted event before dispatch", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)

    const adapter = createLarkAdapter({
      id: "lark-img",
      displayName: "Image Test Bot",
      appId: async () => "cli_app_img",
      appSecret: async () => "secret-img",
      verificationToken: async () => "token-img",
      selfBotOpenId: "ou_bot_img",
      transport: "long-connection",
    })

    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await session.waitForListeners()

    session.push({
      schema: "2.0",
      header: { event_id: "evt_img", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_user_img" } },
        message: {
          message_id: "om_img_1",
          chat_id: "oc_chat_img",
          chat_type: "p2p",
          message_type: "image",
          content: '{"image_key":"img_v3_xyz"}',
          create_time: "1714900000000",
        },
      },
    })

    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    // Enrichment ran on the parsed event before it was emitted to the bus.
    expect(mockEnrich).toHaveBeenCalledTimes(1)
    const enrichedEvent = mockEnrich.mock.calls[0][0] as unknown as NormalizedInboundEvent
    expect(enrichedEvent.messageId).toBe("om_img_1")
    expect(enrichedEvent.segments[0]).toMatchObject({ type: "image", url: "img_v3_xyz" })
    expect(emitted.length).toBeGreaterThanOrEqual(1)
  }, 15000)

  it("maps a bot-menu (快捷指令) click to its configured action", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)

    const adapter = createLarkAdapter({
      id: "lark-menu",
      displayName: "Menu Test Bot",
      appId: async () => "cli_menu",
      appSecret: async () => "secret-menu",
      verificationToken: async () => "token-menu",
      selfBotOpenId: "ou_bot_menu",
      quickCommands: [{ triggerKey: "agenda", action: { type: "slash", value: "/agenda today" } }],
      transport: "long-connection",
    })

    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await session.waitForListeners()

    session.push({
      schema: "2.0",
      header: { event_id: "evt_menu_1", event_type: "application.bot.menu_v6" },
      event: {
        operator: { operator_id: { open_id: "ou_user_777" } },
        event_key: "agenda",
      },
    })

    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    expect(emitted.length).toBeGreaterThanOrEqual(1)
    expect(emitted[0].plainText).toBe("/agenda today")
    expect(emitted[0].conversationRef.channelId).toBe("ou_user_777")
    expect(emitted[0].conversationKey).toBe("lark:lark-menu:ou_user_777:menu-evt_menu_1")
    expect(emitted[0].canReplyToMessage).toBe(false)
  }, 15000)

  it("routes an unmapped bot-menu click to the terminal unknown handler, not the bus", async () => {
    const menuActions = jest.requireMock("./menu-actions") as {
      handleMenuUnknownKey: jest.Mock
      handleMenuLink: jest.Mock
    }
    menuActions.handleMenuUnknownKey.mockClear()
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)

    const adapter = createLarkAdapter({
      id: "lark-menu-unknown",
      displayName: "Menu Test Bot",
      appId: async () => "cli_menu",
      appSecret: async () => "secret-menu",
      verificationToken: async () => "token-menu",
      selfBotOpenId: "ou_bot_menu",
      quickCommands: [{ triggerKey: "agenda", action: { type: "slash", value: "/agenda today" } }],
      transport: "long-connection",
    })

    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await session.waitForListeners()

    session.push({
      schema: "2.0",
      header: { event_id: "evt_menu_2", event_type: "application.bot.menu_v6" },
      event: {
        operator: { operator_id: { open_id: "ou_user_777" } },
        event_key: "never_configured",
      },
    })

    await new Promise((r) => setTimeout(r, 30))
    await adapter.stop()

    expect(emitted).toHaveLength(0)
    expect(menuActions.handleMenuUnknownKey).toHaveBeenCalledTimes(1)
    expect(menuActions.handleMenuUnknownKey.mock.calls[0][1]).toMatchObject({
      kind: "unknown",
      eventKey: "never_configured",
      openId: "ou_user_777",
    })
  }, 15000)

  it("keeps reserved cognia.* static bot menu built-ins working even when larkNativeSlash is off (F13)", async () => {
    const menuActions = jest.requireMock("./menu-actions") as {
      handleMenuUnknownKey: jest.Mock
      handleMenuDisabledKey: jest.Mock
    }
    const reservedClick = {
      schema: "2.0",
      header: { event_id: "evt_menu_3", event_type: "application.bot.menu_v6" },
      event: {
        operator: { operator_id: { open_id: "ou_user_777" } },
        event_key: "cognia.new_task",
      },
    }
    const makeMenuAdapter = (id: string) =>
      createLarkAdapter({
        id,
        displayName: "Menu Test Bot",
        appId: async () => "cli_menu",
        appSecret: async () => "secret-menu",
        verificationToken: async () => "token-menu",
        selfBotOpenId: "ou_bot_menu",
        transport: "long-connection",
      })

    process.env.COGNIA_LARK_NATIVE_SLASH = "0"
    try {
      menuActions.handleMenuUnknownKey.mockClear()
      menuActions.handleMenuDisabledKey.mockClear()
      const session = createFakeLongConnSession()
      mockListen.mockImplementation(session.listenImpl)
      const adapter = makeMenuAdapter("lark-menu-batch-off")
      const { ctx, emitted } = makeCtx()
      await adapter.start(ctx)
      await session.waitForListeners()
      session.push(reservedClick)
      await new Promise((r) => setTimeout(r, 30))
      await adapter.stop()
      expect(menuActions.handleMenuUnknownKey).not.toHaveBeenCalled()
      expect(menuActions.handleMenuDisabledKey).not.toHaveBeenCalled()
      expect(emitted.length).toBeGreaterThanOrEqual(1)
      expect(emitted[0].plainText).toBe("/new")
    } finally {
      delete process.env.COGNIA_LARK_NATIVE_SLASH
    }
  }, 15000)

  it("acks ordinary events after durable emit, nacks on emit failure, and never blocks card callbacks behind slow messages (F01/F07)", async () => {
    const session = createFakeLongConnSession()
    mockListen.mockImplementation(session.listenImpl)
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_lark_ws_open") {
        return (args as { handleId?: string })?.handleId ?? "lark-ws-f01"
      }
      if (cmd === "connectors_lark_callback_respond") return true
      return undefined
    })

    let releaseSlowEmit!: () => void
    const slowEmitPromise = new Promise<void>((resolve) => {
      releaseSlowEmit = resolve
    })
    const { ctx } = makeCtx()
    let emitCount = 0
    ctx.emit = jest.fn(async () => {
      emitCount += 1
      if (emitCount === 1) {
        await slowEmitPromise
      } else {
        throw new Error("dexie_write_failed")
      }
    })

    const adapter = makeAdapter("long-connection")
    await adapter.start(ctx)
    await session.waitForListeners()

    // 1. Push a slow ordinary message (blocks the serial inbound queue).
    session.push({
      schema: "2.0",
      header: { event_id: "evt_slow_1", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_u1" } },
        message: {
          message_id: "om_slow_1",
          chat_id: "oc_c1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "hello" }),
        },
      },
      _cognia_ingest_ack_id: "ack-slow-1",
    })
    await new Promise((r) => setTimeout(r, 15))
    // Before ctx.emit settles, Rust has NOT received { ack: true } yet!
    const ackCallsBefore = mockInvoke.mock.calls.filter(
      ([cmd, args]) =>
        cmd === "connectors_lark_callback_respond" &&
        (args as { callbackId?: string })?.callbackId === "ack-slow-1"
    )
    expect(ackCallsBefore).toHaveLength(0)

    // 2. While the slow message is still blocked, push a card callback — it must
    //    bypass the serial queue immediately (F07).
    mockDispatchCallback.mockClear()
    session.push({
      schema: "2.0",
      header: { event_id: "evt_cb_fast", event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_u1" },
        context: { open_message_id: "om_card_1", open_chat_id: "oc_c1" },
        action: { tag: "button", value: { actionId: "act-1", surfaceId: "s-1" } },
      },
      _cognia_callback_id: "cb-fast-1",
    })
    await new Promise((r) => setTimeout(r, 20))
    // Card callback was dispatched immediately even though the slow ordinary message is still blocked!
    expect(mockDispatchCallback).toHaveBeenCalledTimes(1)

    // 3. Release slow message → ACK true sent.
    releaseSlowEmit()
    await new Promise((r) => setTimeout(r, 20))
    expect(mockInvoke).toHaveBeenCalledWith("connectors_lark_callback_respond", {
      callbackId: "ack-slow-1",
      response: { ack: true },
    })

    // 4. Push second ordinary message whose emit throws → NACK { ack: false } sent (F01).
    session.push({
      schema: "2.0",
      header: { event_id: "evt_fail_2", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_u1" } },
        message: {
          message_id: "om_fail_2",
          chat_id: "oc_c1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "boom" }),
        },
      },
      _cognia_ingest_ack_id: "ack-fail-2",
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(mockInvoke).toHaveBeenCalledWith("connectors_lark_callback_respond", {
      callbackId: "ack-fail-2",
      response: { ack: false },
    })

    await adapter.stop()
  }, 15000)

  it("send() acquires TAT and calls Lark API", async () => {
    // Use fresh appId/appSecret so the cache won't already have a token
    const adapter = createLarkAdapter({
      id: "lark-send-test",
      displayName: "Send Test Bot",
      appId: async () => "cli_send_unique",
      appSecret: async () => "secret_send_unique",
      verificationToken: async () => "token",
      selfBotOpenId: "ou_bot",
      transport: "long-connection",
    })

    mockInvoke
      .mockResolvedValueOnce(makeTatOkResp("t-send-tat")) // TAT fetch
      .mockResolvedValueOnce(makeSendOkResp()) // message send

    const req = {
      conversationRef: {
        platform: "lark" as const,
        adapterId: "lark-send-test",
        channelId: "oc_chat_001",
      },
      segments: [{ type: "text" as const, text: "Hello Lark" }],
      metadata: { idempotencyKey: "k1" },
    }

    expect(adapter.health().lastActivityAt).toBeUndefined()
    const result = await adapter.send(req)
    expect(result.ok).toBe(true)
    // Delivery feedback: the REAL Lark message id must surface so the
    // outbound runner persists it (workflow send output, edit chains).
    expect(result.platformMessageId).toBe("om_resp_001")
    // IM08: Outbound HTTP send succeeding proves nothing about inbound
    // transport liveness — it must NOT promote "starting" → "running" or
    // stamp inbound lastActivityAt.
    expect(adapter.health().lastActivityAt).toBeUndefined()
    expect(adapter.health().state).toBe("starting")

    const httpCalls = mockInvoke.mock.calls.filter(
      ([cmd]: [string]) => cmd === "connectors_http_request"
    )
    expect(httpCalls.length).toBeGreaterThanOrEqual(2)

    const sendCall = httpCalls[1]
    const reqPayload = (sendCall[1] as { req: { url: string; headers: Record<string, string> } })
      .req
    expect(reqPayload.url).toContain("/im/v1/messages")
    expect(reqPayload.headers["Authorization"]).toContain("Bearer t-send-tat")
  })

  // ── send-as-user (opt-in user identity, ADR-0009 v41 / A4; ADR-0243 D12) ──
  // Returns the LAST send call so the refresh test sees the retried request.
  const findSend = () => {
    const sends = mockInvoke.mock.calls.filter(
      ([cmd, args]: [string, unknown]) =>
        cmd === "connectors_http_request" &&
        (args as { req: { url: string } }).req.url.includes("/im/v1/messages")
    )
    return sends[sends.length - 1]
  }

  const sendHeaders = (call: unknown[] | undefined) =>
    (call![1] as { req: { headers: Record<string, string> } }).req.headers

  const httpCallsTo = (substr: string) =>
    mockInvoke.mock.calls.filter(
      ([cmd, args]: [string, unknown]) =>
        cmd === "connectors_http_request" &&
        (args as { req: { url: string } }).req.url.includes(substr)
    )

  describe("send-as-user: only the owner's own turns go out as them (ADR-0243 D12)", () => {
    const fixture = createDbTestFixture({ seeded: false })
    beforeAll(() => fixture.initialize())
    afterEach(() => fixture.restore())
    afterAll(() => fixture.dispose())

    /** The hex SHA-256 of an `open_id`: the Host's name for that person's authorization. */
    const userKey = (openId: string) => createHash("sha256").update(openId).digest("hex")
    const larkPersonOf = (adapterId: string, openId: string) => ({
      kind: "platform" as const,
      platform: "lark" as const,
      adapterId,
      remoteUserId: openId,
    })

    /** Sign the connector in as `openId`: the row its owner and the Host's owners are read from. */
    async function connectOwner(adapterId: string, openId = "ou_owner") {
      const row = {
        id: adapterId,
        type: "lark",
        enabled: true,
        displayName: adapterId,
        // The owner is who the connector is signed in as, among those who authorized it.
        settings: { connectedUser: { openId }, authorizedUsers: { [userKey(openId)]: { openId } } },
        createdAt: 1,
        updatedAt: 1,
      }
      mockGetAdapterInstance.mockImplementation(async (id) => (id === adapterId ? row : undefined))
      await getDb().adapterInstances.put(row as never)
      return { key: userKey(openId), person: larkPersonOf(adapterId, openId) }
    }

    /** A finished IM turn `openId` asked for, delivered by the Host. */
    async function seedTurn(adapterId: string, openId: string) {
      const person = larkPersonOf(adapterId, openId)
      await getDb().sessions.put({
        id: "turn-session",
        title: "IM",
        createdAt: 1,
        updatedAt: 1,
        platformBinding: { platform: "lark", adapterId, conversationKey: "lark:turn:chat" },
      } as never)
      await getDb().executionRuns.put({
        id: "turn-run",
        sessionId: "turn-session",
        kind: "agent-turn",
        sourceId: "input",
        status: "completed",
        title: "Reply",
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
        actingIdentity: {
          schemaVersion: 1,
          rootRunId: "turn-run",
          lane: "delegated",
          trigger: "requester",
          requesters: [person],
          actingPrincipal: person,
          authorityRevision: 0,
        },
      } as never)
      return { executionIdentity: { sessionId: "turn-session", runId: "turn-run" } }
    }

    const textTo = (adapterId: string, idempotencyKey: string) => ({
      conversationRef: { platform: "lark" as const, adapterId, channelId: "oc_chat_u" },
      segments: [{ type: "text" as const, text: "reply" }],
      metadata: { idempotencyKey },
    })

    /** Lark answers: the bot's token, the person's info, and every message send. */
    function mockLark(opts: { tat: string; userInfo?: { status: number; body: unknown } }) {
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd !== "connectors_http_request") return undefined
        const req = (args as { req: { url: string } }).req
        if (req.url.includes("tenant_access_token")) return makeTatOkResp(opts.tat)
        if (req.url.includes("/authen/v1/user_info")) {
          const resp = opts.userInfo ?? {
            status: 200,
            body: { code: 0, data: { open_id: "ou_owner" } },
          }
          return { status: resp.status, headers: {}, body: JSON.stringify(resp.body) }
        }
        return makeSendOkResp()
      })
    }

    it("sends the local person's own reply with the connected owner's token", async () => {
      const adapter = createLarkAdapter({
        id: "lark-asuser",
        displayName: "As-User Bot",
        appId: async () => "cli_asuser",
        appSecret: async () => "secret_asuser",
        verificationToken: async () => "token",
        selfBotOpenId: "ou_bot",
        sendAsUser: true,
        transport: "long-connection",
      })
      const owner = await connectOwner("lark-asuser")
      ;(connectorsLarkUserAuth as jest.Mock).mockResolvedValue({
        configured: true,
        authorizationEpoch: "owner-epoch",
        accessToken: "u-access-tok",
      })
      mockLark({ tat: "t-asuser" })

      const result = await adapter.send(textTo("lark-asuser", "ku"), {
        localAuthorization: LOCAL_PERSON_RUN,
      })

      expect(result.ok).toBe(true)
      expect(sendHeaders(findSend())["Authorization"]).toBe("Bearer u-access-tok")
      // Every read of the authorization names whose it is: the owner's.
      const calls = (connectorsLarkUserAuth as jest.Mock).mock.calls
      expect(calls.length).toBeGreaterThan(0)
      for (const [input] of calls) expect(input).toMatchObject({ principal: owner.key })
      expect(httpCallsTo("tenant_access_token")).toHaveLength(0)
    })

    it("sends an IM turn the owner asked for as them, refreshing their token once, and marks it", async () => {
      const adapterId = "lark-delivery-owner"
      const adapter = createLarkAdapter({
        id: adapterId,
        displayName: "Owner",
        verificationToken: async () => "verify",
        selfBotOpenId: "bot",
        appId: async () => "app-owner",
        appSecret: async () => "secret",
        sendAsUser: true,
        transport: "webhook",
      })
      const owner = await connectOwner(adapterId)
      const identity = await seedTurn(adapterId, "ou_owner")
      let accessToken = "owner-old"
      jest.mocked(connectorsLarkUserAuth).mockImplementation(async (input) => {
        if (input.action === "refresh") accessToken = input.accessToken
        return {
          configured: true,
          authorizationEpoch: "owner-epoch",
          accessToken,
          refreshToken: "refresh-owner",
          refreshRevision: "revision",
        } as never
      })
      const sentTokens: string[] = []
      mockInvoke.mockImplementation(async (command: string, args?: unknown) => {
        if (command !== "connectors_http_request") return undefined
        const req = (args as { req: { url: string; headers: Record<string, string> } }).req
        if (req.url.includes("/oauth/token"))
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              access_token: "owner-new",
              refresh_token: "refresh-new",
              expires_in: 7200,
            }),
          }
        if (req.url.includes("user_info"))
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ code: 0, data: { open_id: "ou_owner" } }),
          }
        if (req.url.includes("/im/v1/messages")) {
          sentTokens.push(req.headers.Authorization)
          if (req.headers.Authorization === "Bearer owner-old")
            return { status: 401, headers: {}, body: JSON.stringify({ code: 99991677 }) }
          return makeSendOkResp()
        }
        throw new Error("Unexpected transport identity")
      })

      expect((await adapter.send(textTo(adapterId, "owner-reply") as never, identity)).ok).toBe(
        true
      )
      expect(sentTokens).toEqual(["Bearer owner-old", "Bearer owner-new"])
      for (const [input] of jest.mocked(connectorsLarkUserAuth).mock.calls)
        expect(input).toMatchObject({ principal: owner.key })
      const run = (await getDb().executionRuns.get("turn-run")) as unknown as {
        personalMarks?: Array<{ person: unknown; source: string }>
      }
      expect(run.personalMarks).toEqual([
        expect.objectContaining({ person: owner.person, source: "lark-user" }),
      ])
    })

    it.each([
      ["a member's turn", "member"],
      ["a send with no execution identity", "none"],
    ] as const)(
      "sends %s as the bot, never reading the owner's authorization",
      async (_label, who) => {
        const adapterId = `lark-member-${who}`
        const adapter = createLarkAdapter({
          id: adapterId,
          displayName: "Member",
          verificationToken: async () => "verify",
          selfBotOpenId: "bot",
          appId: async () => `app-member-${who}`,
          appSecret: async () => "secret",
          sendAsUser: true,
          transport: "webhook",
        })
        await connectOwner(adapterId)
        const identity = who === "member" ? await seedTurn(adapterId, "ou_member") : undefined
        mockLark({ tat: `t-bot-${who}` })

        const result = await adapter.send(textTo(adapterId, `member-${who}`) as never, identity)

        expect(result.ok).toBe(true)
        expect(sendHeaders(findSend())["Authorization"]).toBe(`Bearer t-bot-${who}`)
        expect(connectorsLarkUserAuth).not.toHaveBeenCalled()
        expect(httpCallsTo("/authen/v1/user_info")).toHaveLength(0)
      }
    )

    it.each([
      ["is no longer configured", "unconfigured"],
      ["is refused by Lark", "refused"],
    ] as const)(
      "stops the owner's turn when their authorization %s, never falling back to the bot",
      async (_label, failure) => {
        const adapterId = `lark-owner-${failure}`
        const adapter = createLarkAdapter({
          id: adapterId,
          displayName: "Owner",
          verificationToken: async () => "verify",
          selfBotOpenId: "bot",
          appId: async () => `app-owner-${failure}`,
          appSecret: async () => "secret",
          sendAsUser: true,
          transport: "webhook",
        })
        await connectOwner(adapterId)
        const identity = await seedTurn(adapterId, "ou_owner")
        ;(connectorsLarkUserAuth as jest.Mock).mockResolvedValue(
          failure === "unconfigured"
            ? { configured: false, authorizationEpoch: "owner-epoch" }
            : { configured: true, authorizationEpoch: "owner-epoch", accessToken: "u-revoked" }
        )
        mockLark({
          tat: `t-bot-${failure}`,
          // Not a token invalidation: no refresh would make it usable.
          userInfo: { status: 403, body: { code: 99991672, msg: "no permission" } },
        })

        const result = await adapter.send(textTo(adapterId, `owner-${failure}`) as never, identity)

        expect(result).toMatchObject({
          ok: false,
          error: { code: "identity_reauthorization_required", retryable: false },
        })
        expect(findSend()).toBeUndefined()
        expect(httpCallsTo("tenant_access_token")).toHaveLength(0)
      }
    )

    it.each(["tenant-token", "first-upload"])(
      "fences each upload when reauthorized during %s",
      async (boundary) => {
        const adapterId = `lark-origin-send-${boundary}`
        await connectOwner(adapterId)
        let state = { configured: true, authorizationEpoch: "sender-a", accessToken: "access-a" }
        ;(connectorsLarkUserAuth as jest.Mock).mockImplementation(async () => ({ ...state }))
        const adapter = createLarkAdapter({
          id: adapterId,
          displayName: "Origin",
          appId: async () => `cli_origin_send_${boundary}`,
          appSecret: async () => "secret-origin",
          verificationToken: async () => "verify",
          selfBotOpenId: "bot",
          sendAsUser: true,
          transport: "webhook",
        })
        mockInvoke.mockImplementation(async (command: string, args?: unknown) => {
          if (command === "connectors_lark_upload_image") {
            state = { ...state, authorizationEpoch: "sender-b", accessToken: "access-b" }
            return "fixture-image-key"
          }
          if (command === "connectors_http_request") {
            const { req } = args as { req: { url: string } }
            if (req.url.includes("tenant_access_token")) {
              if (boundary === "tenant-token")
                state = { ...state, authorizationEpoch: "sender-b", accessToken: "access-b" }
              return makeTatOkResp("origin-bot")
            }
            if (req.url.includes("user_info"))
              return {
                status: 200,
                headers: {},
                body: JSON.stringify({ code: 0, data: { open_id: "ou_owner" } }),
              }
            return makeSendOkResp()
          }
        })
        const result = await adapter.send(
          {
            conversationRef: { platform: "lark", adapterId, channelId: "oc_origin" },
            segments: [
              { type: "image", url: "https://fixture.invalid/image.png" },
              { type: "image", url: "https://fixture.invalid/image2.png" },
            ],
            metadata: { idempotencyKey: "origin-send" },
          },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
        const uploads = mockInvoke.mock.calls.filter(
          ([command]) => command === "connectors_lark_upload_image"
        )
        expect(uploads).toHaveLength(boundary === "tenant-token" ? 0 : 1)
        expect(result.ok).toBe(false)
        expect(findSend()).toBeUndefined()
      }
    )

    it("refuses instead of changing identity when sendAsUser has no owner signed in", async () => {
      const adapter = createLarkAdapter({
        id: "lark-nouser",
        displayName: "No-User Bot",
        appId: async () => "cli_nouser",
        appSecret: async () => "secret_nouser",
        verificationToken: async () => "token",
        selfBotOpenId: "ou_bot",
        sendAsUser: true,
        transport: "long-connection",
      })
      mockLark({ tat: "t-bot" })

      const result = await adapter.send(textTo("lark-nouser", "kb"), {
        localAuthorization: LOCAL_PERSON_RUN,
      })

      expect(result).toMatchObject({
        ok: false,
        error: { code: "identity_reauthorization_required", retryable: false },
      })
      expect(httpCallsTo("tenant_access_token")).toHaveLength(0)
      expect(findSend()).toBeUndefined()
      expect(connectorsLarkUserAuth).not.toHaveBeenCalled()
    })

    it("refreshes the user token on invalidation and retries the send once", async () => {
      const adapter = createLarkAdapter({
        id: "lark-refresh",
        displayName: "Refresh Bot",
        appId: async () => "cli_refresh",
        appSecret: async () => "secret_refresh",
        verificationToken: async () => "token",
        selfBotOpenId: "ou_bot",
        sendAsUser: true,
        transport: "long-connection",
      })
      await connectOwner("lark-refresh")

      let sendAttempts = 0
      let currentUserToken = "u-old"
      ;(connectorsLarkUserAuth as jest.Mock).mockImplementation((input) =>
        mockInvoke("connectors_lark_user_auth", { input })
      )
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "connectors_lark_user_auth") {
          const input = (args as { input: { action: string; accessToken?: string } }).input
          if (input.action === "refresh") currentUserToken = input.accessToken!
          return {
            authorizationEpoch: "same-user",
            configured: true,
            accessToken: currentUserToken,
            refreshToken: "u-refresh-old",
            refreshRevision: "refresh-1",
          }
        }
        if (cmd === "connectors_http_request") {
          const req = (args as { req: { url: string; headers: Record<string, string> } }).req
          if (req.url.includes("tenant_access_token")) return makeTatOkResp("tat-r")
          if (req.url.includes("/oauth/token")) {
            // v2 token endpoint — flat OAuth 2.0 refresh response.
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                code: 0,
                access_token: "u-new",
                refresh_token: "u-refresh-new",
                expires_in: 7200,
                refresh_token_expires_in: 31_104_000,
                token_type: "Bearer",
              }),
            }
          }
          if (req.url.includes("/authen/v1/user_info")) {
            if (req.headers["Authorization"] === "Bearer u-old") {
              return {
                status: 401,
                headers: {},
                body: JSON.stringify({ code: 99991677, msg: "invalid user access token" }),
              }
            }
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({ code: 0, data: { open_id: "ou_owner" } }),
            }
          }
          if (req.url.includes("/im/v1/messages")) {
            sendAttempts++
            if (req.headers["Authorization"] === "Bearer u-old") {
              return {
                status: 401,
                headers: {},
                body: JSON.stringify({ code: 99991677, msg: "invalid user access token" }),
              }
            }
            return makeSendOkResp()
          }
        }
        return undefined
      })

      const result = await adapter.send(
        {
          conversationRef: { platform: "lark", adapterId: "lark-refresh", channelId: "oc_chat_r" },
          segments: [{ type: "text", text: "retry me" }],
          metadata: { idempotencyKey: "kr" },
        },
        { localAuthorization: LOCAL_PERSON_RUN }
      )

      expect(result.ok).toBe(true)
      expect(sendAttempts).toBe(1) // identity was refreshed before the first message-side effect
      expect(sendHeaders(findSend())["Authorization"]).toBe("Bearer u-new")
    })

    it("does not report the chat of a message sent as the connected person", async () => {
      const adapter = createLarkAdapter({
        id: "lark-landed-user",
        displayName: "As-User Bot",
        appId: async () => "cli_landed_user",
        appSecret: async () => "secret",
        verificationToken: async () => "token",
        selfBotOpenId: "ou_bot",
        sendAsUser: true,
        transport: "long-connection",
      })
      await connectOwner("lark-landed-user")
      ;(connectorsLarkUserAuth as jest.Mock).mockResolvedValue({
        configured: true,
        authorizationEpoch: "owner-epoch",
        accessToken: "u-landed",
      })
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd !== "connectors_http_request") return undefined
        const url = (args as { req: { url: string } }).req.url
        if (url.includes("tenant_access_token")) return makeTatOkResp("t-x")
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 0, data: { message_id: "om_u", chat_id: "oc_user_dm" } }),
        }
      })
      const result = await adapter.send(
        {
          conversationRef: {
            platform: "lark",
            adapterId: "lark-landed-user",
            channelId: "ou_person",
          },
          segments: [{ type: "text", text: "hi" }],
          metadata: { idempotencyKey: "k-landed-user" },
        },
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      expect(result.ok).toBe(true)
      expect(sendHeaders(findSend())["Authorization"]).toBe("Bearer u-landed")
      expect(result).not.toHaveProperty("platformChatId")
    })

    it("preserves rate-limit, 5xx, network, and 230099 template fallback on send-as-user without false reauth or bot downgrade (IM06)", async () => {
      const adapterId = "lark-im06-user"
      const adapter = createLarkAdapter({
        id: adapterId,
        displayName: "IM06 User Bot",
        appId: async () => "cli_im06",
        appSecret: async () => "sec_im06",
        verificationToken: async () => "tok",
        selfBotOpenId: "ou_bot",
        sendAsUser: true,
        transport: "webhook",
      })
      await connectOwner(adapterId)
      ;(connectorsLarkUserAuth as jest.Mock).mockResolvedValue({
        configured: true,
        authorizationEpoch: "owner-epoch",
        accessToken: "u-valid-tok",
      })

      const stubUserInfoAndSend = (sendHandler: () => Promise<unknown>) => {
        mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
          if (cmd !== "connectors_http_request") return undefined
          const url = (args as { req: { url: string } }).req.url
          if (url.includes("tenant_access_token")) throw new Error("must not downgrade to bot TAT")
          if (url.includes("/authen/v1/user_info")) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({ code: 0, data: { open_id: "ou_owner" } }),
            }
          }
          if (url.includes("/im/v1/messages")) return sendHandler()
          return undefined
        })
      }

      // 1) Group rate-limit 230020 → rate_limited, retryable (NOT identity_reauthorization_required)
      stubUserInfoAndSend(async () => ({
        status: 400,
        headers: { "x-ogw-ratelimit-reset": "4" },
        body: JSON.stringify({ code: 230020, msg: "group message frequency limit" }),
      }))
      const rlRes = await adapter.send(textTo(adapterId, "im06-rl"), {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      expect(rlRes).toMatchObject({
        ok: false,
        error: { code: "rate_limited", retryable: true, retryAfterMs: 4000 },
      })

      // 2) Upstream 503 → platform_5xx, retryable
      stubUserInfoAndSend(async () => ({
        status: 503,
        headers: {},
        body: "service unavailable",
      }))
      const s5xxRes = await adapter.send(textTo(adapterId, "im06-503"), {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      expect(s5xxRes).toMatchObject({
        ok: false,
        error: { code: "platform_5xx", retryable: true },
      })

      // 3) Network error → network, retryable
      stubUserInfoAndSend(async () => {
        throw new Error("ECONNRESET")
      })
      const netRes = await adapter.send(textTo(adapterId, "im06-net"), {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      expect(netRes).toMatchObject({
        ok: false,
        error: { code: "network", retryable: true },
      })

      // 4) Card template rejection 230099 triggers built-in fallback card, still sent as user!
      let sendCount = 0
      stubUserInfoAndSend(async () => {
        sendCount += 1
        if (sendCount === 1) {
          return {
            status: 400,
            headers: {},
            body: JSON.stringify({ code: 230099, msg: "template rejected" }),
          }
        }
        return makeSendOkResp()
      })
      const tplRes = await adapter.send(
        {
          conversationRef: { platform: "lark", adapterId, channelId: "oc_chat_u" },
          segments: [
            {
              type: "card",
              card: {
                kind: "lark",
                payload: {
                  type: "template",
                  data: {
                    template_id: "AAq_1",
                    template_version_name: "1.0.0",
                    template_variable: {},
                  },
                  fallback: {
                    schema: "2.0",
                    body: { elements: [{ tag: "markdown", content: "fallback body" }] },
                  },
                },
              },
            },
          ],
          metadata: { idempotencyKey: "im06-tpl" },
        },
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      expect(tplRes.ok).toBe(true)
      expect(sendCount).toBe(2)
      expect(sendHeaders(findSend())["Authorization"]).toBe("Bearer u-valid-tok")
      expect(tplRes.downgrades).toEqual([
        { from: "card", to: "card", reason: "lark_result_template_rejected" },
      ])
    })
  })

  it("setTyping is absent (typing is undeclared — absence means unsupported)", () => {
    const adapter = makeAdapter()
    expect(adapter.setTyping).toBeUndefined()
  })

  it("fetchHistory() calls /im/v1/messages and yields parsed messages", async () => {
    // Fixture uses the REAL history-item shape (verified live against the
    // Feishu API): flat `sender.{id,id_type}` (not nested `sender_id`),
    // `msg_type` (not `message_type`) and content under `body.content`.
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd !== "connectors_http_request") return undefined
      const req = (args as { req: { url: string } }).req
      if (req.url.includes("/im/v1/messages")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  message_id: "om_hist_001",
                  chat_id: "oc_chat_001",
                  msg_type: "text",
                  body: { content: '{"text":"history from lark"}' },
                  create_time: "1714900000000",
                  deleted: false,
                  sender: { id: "ou_hist_001", id_type: "open_id", sender_type: "user" },
                },
                // Bot/app sender — history reports app_id, must still parse.
                {
                  message_id: "om_hist_002",
                  chat_id: "oc_chat_001",
                  msg_type: "text",
                  body: { content: '{"text":"from our own bot"}' },
                  create_time: "1714900001000",
                  deleted: false,
                  sender: { id: "cli_app_1", id_type: "app_id", sender_type: "app" },
                },
                // Recalled — no recoverable content, must be skipped.
                {
                  message_id: "om_hist_003",
                  chat_id: "oc_chat_001",
                  msg_type: "text",
                  body: { content: "This message was recalled" },
                  deleted: true,
                  sender: { id: "ou_hist_001", id_type: "open_id", sender_type: "user" },
                },
                // System notice (join/invite banner) — skipped.
                {
                  message_id: "om_hist_004",
                  chat_id: "oc_chat_001",
                  msg_type: "system",
                  body: { content: '{"template":"{from_user} invited {to_chatters}."}' },
                  deleted: false,
                  sender: { id: "", id_type: "", sender_type: "" },
                },
              ],
              has_more: false,
            },
          }),
        }
      }
      return makeTatOkResp("t-history")
    })

    const adapter = makeAdapter()
    const events: NormalizedInboundEvent[] = []
    for await (const evt of adapter.fetchHistory!("lark:lark-1:oc_chat_001", {
      after: "1714899900",
      before: "1714900100",
    })) {
      events.push(evt)
    }
    expect(events).toHaveLength(2)
    expect(events[0].messageId).toBe("om_hist_001")
    expect(events[0].plainText).toBe("history from lark")
    expect(events[0].sender.remoteUserId).toBe("ou_hist_001")
    expect(events[0].sender.kind).toBe("human")
    expect(events[1].messageId).toBe("om_hist_002")
    expect(events[1].plainText).toBe("from our own bot")
    expect(events[1].sender.remoteUserId).toBe("cli_app_1")
    expect(events[1].sender.kind).toBe("bot")

    const historyCall = mockInvoke.mock.calls.find(
      ([cmd, args]: [string, { req?: { url?: string } }]) =>
        cmd === "connectors_http_request" && args.req?.url?.includes("/im/v1/messages")
    )
    expect(historyCall).toBeDefined()
    const url = new URL((historyCall![1] as { req: { url: string } }).req.url)
    expect(url.searchParams.get("container_id_type")).toBe("chat")
    expect(url.searchParams.get("container_id")).toBe("oc_chat_001")
    expect(url.searchParams.get("page_size")).toBe("50")
    expect(url.searchParams.get("start_time")).toBe("1714899900")
    expect(url.searchParams.get("end_time")).toBe("1714900100")
  })

  it("refreshCredentials() resolves without error", async () => {
    const adapter = makeAdapter()
    await expect(adapter.refreshCredentials!()).resolves.toBeUndefined()
  })

  // ── forward / merge-forward / urgent / read-receipt / reaction removal ──
  function mockHttp(dataByUrl: (url: string) => unknown) {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd === "connectors_http_request") {
        const url = (args as { req: { url: string } }).req.url
        if (url.includes("tenant_access_token")) return makeTatOkResp("t-x")
        return { status: 200, headers: {}, body: JSON.stringify(dataByUrl(url)) }
      }
      return undefined
    })
  }
  const httpCallTo = (substr: string) =>
    mockInvoke.mock.calls.find(
      ([cmd, args]: [string, unknown]) =>
        cmd === "connectors_http_request" &&
        (args as { req: { url: string } }).req.url.includes(substr)
    )?.[1] as { req: { url: string; method: string; body?: string } } | undefined

  it("forwardMessage() POSTs to /forward and surfaces the new message id", async () => {
    mockHttp(() => ({ code: 0, data: { message_id: "om_fwd" } }))
    const res = await makeAdapter().forwardMessage!({ messageId: "om_1", target: "oc_dest" })
    expect(res.ok).toBe(true)
    expect(res.platformMessageId).toBe("om_fwd")
    const call = httpCallTo("/forward")
    expect(call?.req.method).toBe("POST")
    expect(call?.req.url).toContain("receive_id_type=chat_id")
    expect(JSON.parse(call!.req.body!).receive_id).toBe("oc_dest")
  })

  it("forwardMessage() merge-forwards multiple ids", async () => {
    mockHttp(() => ({
      code: 0,
      data: { message: { message_id: "om_merged" }, invalid_message_id_list: [] },
    }))
    const res = await makeAdapter().forwardMessage!({
      messageIds: ["om_1", "om_2"],
      target: "oc_dest",
    })
    expect(res).toEqual({ ok: true, platformMessageId: "om_merged" })
    const call = httpCallTo("merge_forward")
    expect(call?.req.method).toBe("POST")
    expect(JSON.parse(call!.req.body!).message_id_list).toEqual(["om_1", "om_2"])
  })

  it("forwardMessage() forwards single and merge-forward payloads to a topic thread_id (IM01)", async () => {
    mockHttp(() => ({ code: 0, data: { message_id: "om_fwd_thread" } }))
    const single = await makeAdapter().forwardMessage!({
      messageId: "om_1",
      target: "lark:lark-1:oc_dest:omt_topic_9",
    })
    expect(single.ok).toBe(true)
    const singleCall = httpCallTo("/forward")
    expect(singleCall?.req.url).toContain("receive_id_type=thread_id")
    expect(JSON.parse(singleCall!.req.body!).receive_id).toBe("omt_topic_9")

    mockInvoke.mockClear()
    mockHttp(() => ({ code: 0, data: { message_id: "om_merged_thread" } }))
    const merged = await makeAdapter().forwardMessage!({
      messageIds: ["om_1", "om_2"],
      target: "lark:lark-1:oc_dest:omt_topic_9",
    })
    expect(merged.ok).toBe(true)
    const mergedCall = httpCallTo("merge_forward")
    expect(mergedCall?.req.url).toContain("receive_id_type=thread_id")
    expect(JSON.parse(mergedCall!.req.body!).receive_id).toBe("omt_topic_9")
  })

  it("forwardMessage() resolves an om_ root topic key to its verified omt_ thread_id and refuses unresolvable threads (IM01)", async () => {
    mockHttp((url) => {
      if (url.includes("/im/v1/messages/om_root_ok")) {
        return {
          code: 0,
          data: {
            items: [{ message_id: "om_root_ok", chat_id: "oc_dest", thread_id: "omt_resolved" }],
          },
        }
      }
      if (url.includes("/im/v1/messages/om_root_plain")) {
        return {
          code: 0,
          data: { items: [{ message_id: "om_root_plain", chat_id: "oc_dest" }] },
        }
      }
      return { code: 0, data: { message_id: "om_fwd_ok" } }
    })
    const okRes = await makeAdapter().forwardMessage!({
      messageId: "om_1",
      target: "lark:lark-1:oc_dest:om_root_ok",
    })
    expect(okRes.ok).toBe(true)
    const okCall = httpCallTo("/forward")
    expect(okCall?.req.url).toContain("receive_id_type=thread_id")
    expect(JSON.parse(okCall!.req.body!).receive_id).toBe("omt_resolved")

    mockInvoke.mockClear()
    const badRes = await makeAdapter().forwardMessage!({
      messageId: "om_1",
      target: "lark:lark-1:oc_dest:om_root_plain",
    })
    expect(badRes.ok).toBe(false)
    expect(badRes.error?.code).toBe("validation")
    expect(httpCallTo("/forward")).toBeUndefined()
  })

  it("addReaction() surfaces the reaction_id and removeReaction() DELETEs it", async () => {
    mockHttp((url) =>
      url.includes("/reactions") ? { code: 0, data: { reaction_id: "rx_9" } } : { code: 0 }
    )
    const adapter = makeAdapter()
    const ref = await adapter.addReaction!("om_1", "THUMBSUP")
    expect((ref as { reactionId?: string }).reactionId).toBe("rx_9")
    await adapter.removeReaction!("om_1", "rx_9")
    expect(httpCallTo("/reactions/rx_9")?.req.method).toBe("DELETE")
  })

  it("getReadReceipt() GETs read_users and parses readers", async () => {
    mockHttp(() => ({
      code: 0,
      data: { items: [{ user_id: "ou_a", timestamp: "1700000000" }], has_more: false },
    }))
    const rr = await makeAdapter().getReadReceipt!("om_1")
    expect(rr.readers).toEqual([{ userId: "ou_a", readAt: 1700000000 }])
    expect(rr.hasMore).toBe(false)
    expect(httpCallTo("read_users")?.req.method).toBe("GET")
  })

  it("sendUrgent() PATCHes urgent_app with the user_id_list", async () => {
    mockHttp(() => ({ code: 0, data: {} }))
    await makeAdapter().sendUrgent!("om_1", ["ou_a"], "app")
    const call = httpCallTo("urgent_app")
    expect(call?.req.method).toBe("PATCH")
    expect(JSON.parse(call!.req.body!).user_id_list).toEqual(["ou_a"])
  })

  it("messageRoute() places a message by the chat the platform reports (ADR-0239)", async () => {
    mockHttp((url) =>
      url.includes("om_here")
        ? { code: 0, data: { items: [{ message_id: "om_here", chat_id: "oc_1" }] } }
        : url.includes("om_there")
          ? { code: 0, data: { items: [{ message_id: "om_there", chat_id: "oc_2" }] } }
          : { code: 0, data: { items: [] } }
    )
    const adapter = makeAdapter()
    const ref = { platform: "lark" as const, adapterId: "lark-1", channelId: "oc_1" }
    await expect(adapter.messageRoute!("om_here", "reply", ref)).resolves.toBe("within")
    expect(httpCallTo("/im/v1/messages/om_here")?.req.method).toBe("GET")
    await expect(adapter.messageRoute!("om_there", "edit", ref)).resolves.toBe("elsewhere")
    await expect(adapter.messageRoute!("om_gone", "reply", ref)).resolves.toBe("unknown")
  })

  it("messageRoute() enforces thread isolation when conversationRef narrows to a topic (A01)", async () => {
    mockHttp((url) => {
      if (url.includes("om_t1")) {
        return {
          code: 0,
          data: { items: [{ message_id: "om_t1", chat_id: "oc_1", thread_id: "omt_1" }] },
        }
      }
      if (url.includes("om_t2")) {
        return {
          code: 0,
          data: { items: [{ message_id: "om_t2", chat_id: "oc_1", thread_id: "omt_2" }] },
        }
      }
      return { code: 0, data: { items: [{ message_id: "om_main", chat_id: "oc_1" }] } }
    })
    const adapter = makeAdapter()
    const threadRef = {
      platform: "lark" as const,
      adapterId: "lark-1",
      channelId: "oc_1",
      threadTs: "omt_1",
    }
    await expect(adapter.messageRoute!("om_t1", "reply", threadRef)).resolves.toBe("within")
    await expect(adapter.messageRoute!("om_t2", "reply", threadRef)).resolves.toBe("elsewhere")
    await expect(adapter.messageRoute!("om_main", "edit", threadRef)).resolves.toBe("elsewhere")
  })

  it("messageRoute() caches a message's chat", async () => {
    mockHttp(() => ({ code: 0, data: { items: [{ message_id: "om_1", chat_id: "oc_1" }] } }))
    const adapter = makeAdapter()
    const ref = { platform: "lark" as const, adapterId: "lark-1", channelId: "oc_1" }
    await adapter.messageRoute!("om_1", "reply", ref)
    const lookups = () =>
      mockInvoke.mock.calls.filter(
        ([cmd, args]: [string, unknown]) =>
          cmd === "connectors_http_request" &&
          (args as { req: { url: string } }).req.url.includes("/im/v1/messages/om_1")
      ).length
    const before = lookups()
    await expect(adapter.messageRoute!("om_1", "edit", ref)).resolves.toBe("within")
    expect(lookups()).toBe(before)
  })

  it("messageRoute() places a person's message in the bot's single chat with them", async () => {
    const chats: Record<string, string> = { oc_dm: "p2p", oc_group: "group" }
    mockHttp((url) => {
      const chat = /\/im\/v1\/chats\/([^/?]+)/.exec(url)?.[1]
      if (chat) return chats[chat] ? { code: 0, data: { chat_mode: chats[chat] } } : { code: 0 }
      const id = /\/im\/v1\/messages\/([^/?]+)/.exec(url)?.[1] ?? ""
      const [chatId, sender] = {
        om_mine: ["oc_dm", "ou_person"],
        om_other: ["oc_dm", "ou_someone"],
        om_bot: ["oc_dm", undefined],
        om_group: ["oc_group", "ou_person"],
        om_nomode: ["oc_unknown", "ou_person"],
      }[id] ?? [undefined, undefined]
      if (!chatId) return { code: 0, data: { items: [] } }
      return {
        code: 0,
        data: {
          items: [
            {
              message_id: id,
              chat_id: chatId,
              sender: sender
                ? { id: sender, id_type: "open_id", sender_type: "user" }
                : { id: "cli_app", id_type: "app_id", sender_type: "app" },
            },
          ],
        },
      }
    })
    const adapter = makeAdapter()
    const ref = { platform: "lark" as const, adapterId: "lark-1", channelId: "ou_person" }
    await expect(adapter.messageRoute!("om_mine", "reply", ref)).resolves.toBe("within")
    expect(httpCallTo("/im/v1/chats/oc_dm")?.req.method).toBe("GET")
    // Another person's message is in their single chat with the bot.
    await expect(adapter.messageRoute!("om_other", "reply", ref)).resolves.toBe("elsewhere")
    // The bot's own message, in a single chat nobody wrote in: whose it is
    // cannot be read from the chat.
    await expect(adapter.messageRoute!("om_bot", "edit", ref)).resolves.toBe("unknown")
    await expect(adapter.messageRoute!("om_group", "reply", ref)).resolves.toBe("elsewhere")
    await expect(adapter.messageRoute!("om_nomode", "reply", ref)).resolves.toBe("unknown")
    // A chat's mode is cached like a message's chat.
    const modeLookups = () =>
      mockInvoke.mock.calls.filter(
        ([cmd, args]: [string, unknown]) =>
          cmd === "connectors_http_request" &&
          (args as { req: { url: string } }).req.url.includes("/im/v1/chats/oc_dm")
      ).length
    const before = modeLookups()
    await expect(adapter.messageRoute!("om_mine", "edit", ref)).resolves.toBe("within")
    expect(modeLookups()).toBe(before)
  })

  describe("messageRoute() for the bot's own message in a single chat (ADR-0239)", () => {
    const ref = { platform: "lark" as const, adapterId: "lark-1", channelId: "ou_person" }
    /** `om_bot` is the bot's, in `oc_dm` (p2p); the chat's history holds `writers`. */
    function mockDm(writers: Array<string | undefined>, chatMode = "p2p") {
      mockHttp((url) => {
        if (url.includes("/im/v1/chats/")) return { code: 0, data: { chat_mode: chatMode } }
        if (url.includes("container_id=")) {
          const page = url.includes("page_token=") ? Number(/page_token=p(\d+)/.exec(url)![1]) : 0
          const writer = writers[page]
          return {
            code: 0,
            data: {
              items: [
                { sender: { id: "cli_app", id_type: "app_id", sender_type: "app" } },
                ...(writer
                  ? [{ sender: { id: writer, id_type: "open_id", sender_type: "user" } }]
                  : []),
              ],
              has_more: page + 1 < writers.length,
              ...(page + 1 < writers.length ? { page_token: `p${page + 1}` } : {}),
            },
          }
        }
        return {
          code: 0,
          data: {
            items: [
              {
                message_id: "om_bot",
                chat_id: "oc_dm",
                sender: { id: "cli_app", id_type: "app_id", sender_type: "app" },
              },
            ],
          },
        }
      })
    }

    it("places it in a chat the host's sends to the person landed in, without more lookups", async () => {
      mockDm([])
      await expect(
        makeAdapter().messageRoute!("om_bot", "edit", ref, { landedChatIds: ["oc_dm"] })
      ).resolves.toBe("within")
      expect(httpCallTo("/im/v1/chats/")).toBeUndefined()
      expect(httpCallTo("container_id=")).toBeUndefined()
    })

    it("places it elsewhere when the person's single chat is known to be another", async () => {
      mockDm(["ou_person"])
      await expect(
        makeAdapter().messageRoute!("om_bot", "edit", ref, { landedChatIds: ["oc_their_dm"] })
      ).resolves.toBe("elsewhere")
      expect(httpCallTo("container_id=")).toBeUndefined()
    })

    it("still places a group message elsewhere whatever landed", async () => {
      mockDm([], "group")
      await expect(
        makeAdapter().messageRoute!("om_bot", "reply", ref, { landedChatIds: ["oc_their_dm"] })
      ).resolves.toBe("elsewhere")
    })

    it("reads the chat's person from who wrote there", async () => {
      mockDm([undefined, undefined, "ou_person"])
      const adapter = makeAdapter()
      await expect(adapter.messageRoute!("om_bot", "reply", ref)).resolves.toBe("within")
      const history = () =>
        mockInvoke.mock.calls.filter(
          ([cmd, args]: [string, unknown]) =>
            cmd === "connectors_http_request" &&
            (args as { req: { url: string } }).req.url.includes("container_id=oc_dm")
        )
      expect(history()).toHaveLength(3)
      expect((history()[0][1] as { req: { url: string } }).req.url).toContain(
        "sort_type=ByCreateTimeDesc"
      )
      // The chat's person is cached.
      await expect(adapter.messageRoute!("om_bot", "edit", ref)).resolves.toBe("within")
      expect(history()).toHaveLength(3)
    })

    it("places it elsewhere when another person wrote there, and cannot tell when nobody did", async () => {
      mockDm(["ou_someone"])
      await expect(makeAdapter().messageRoute!("om_bot", "reply", ref)).resolves.toBe("elsewhere")
      mockDm([undefined, undefined, undefined, undefined, undefined, "ou_person"])
      // Five pages read; the person wrote only further back.
      await expect(makeAdapter().messageRoute!("om_bot", "reply", ref)).resolves.toBe("unknown")
    })
  })

  it("send() reports the chat a new message to a person landed in", async () => {
    mockHttp((url) =>
      url.includes("receive_id_type=")
        ? { code: 0, data: { message_id: "om_new", chat_id: "oc_dm" } }
        : { code: 0, data: { message_id: "om_reply", chat_id: "oc_dm" } }
    )
    const adapter = makeAdapter()
    const conversationRef = {
      platform: "lark" as const,
      adapterId: "lark-1",
      channelId: "ou_person",
    }
    await expect(
      adapter.send({
        conversationRef,
        segments: [{ type: "text", text: "hi" }],
        metadata: { idempotencyKey: "k-landed" },
      })
    ).resolves.toMatchObject({ ok: true, platformMessageId: "om_new", platformChatId: "oc_dm" })
    // A reply lands in its parent's chat: it says nothing of the receive id.
    const reply = await adapter.send({
      conversationRef,
      segments: [{ type: "text", text: "re" }],
      replyTo: { messageId: "om_parent" },
      metadata: { idempotencyKey: "k-landed-reply" },
    })
    expect(reply.ok).toBe(true)
    expect(reply).not.toHaveProperty("platformChatId")
  })

  it("messageRoute() cannot compare any other reference", async () => {
    mockHttp(() => ({ code: 0, data: { items: [{ message_id: "om_1", chat_id: "oc_1" }] } }))
    const adapter = makeAdapter()
    for (const channelId of ["", "on_union", "cli_app"]) {
      await expect(
        adapter.messageRoute!("om_1", "reply", { platform: "lark", adapterId: "lark-1", channelId })
      ).resolves.toBe("unknown")
    }
    expect(httpCallTo("/im/v1/messages/om_1")).toBeUndefined()
  })

  it("messageRoute() throws when Lark cannot be asked now, and does not cache it", async () => {
    const ref = { platform: "lark" as const, adapterId: "lark-1", channelId: "oc_1" }
    const adapter = makeAdapter()
    const failWith = (resp: { status: number; body: unknown } | Error) =>
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "connectors_keyring_get") return null
        if (cmd !== "connectors_http_request") return undefined
        const url = (args as { req: { url: string } }).req.url
        if (url.includes("tenant_access_token")) return makeTatOkResp("t-x")
        if (resp instanceof Error) throw resp
        return { status: resp.status, headers: {}, body: JSON.stringify(resp.body) }
      })
    for (const failure of [
      new Error("connection reset"),
      { status: 503, body: { code: 1, msg: "unavailable" } },
      { status: 429, body: { code: 1, msg: "slow down" } },
      { status: 400, body: { code: 99991400, msg: "frequency limit" } },
    ]) {
      failWith(failure)
      await expect(adapter.messageRoute!("om_1", "reply", ref)).rejects.toBeDefined()
    }
    mockHttp(() => ({ code: 0, data: { items: [{ message_id: "om_1", chat_id: "oc_1" }] } }))
    await expect(adapter.messageRoute!("om_1", "reply", ref)).resolves.toBe("within")
  })

  describe("messageRoute() when Lark hides the message from the bot (ADR-0239)", () => {
    const ref = { platform: "lark" as const, channelId: "oc_1" }
    function adapterAs(id: string, sendAsUser?: boolean) {
      return createLarkAdapter({
        id,
        displayName: "Hidden",
        appId: async () => `cli_${id}`,
        appSecret: async () => "secret",
        verificationToken: async () => "token",
        selfBotOpenId: "ou_bot",
        transport: "long-connection",
        sendAsUser,
      })
    }
    /** The bot gets `status` / `botCode` on every lookup; a person's token would read it. */
    function mockLookups(opts: { botCode: number; status?: number; userToken?: string }) {
      ;(connectorsLarkUserAuth as jest.Mock).mockResolvedValue({
        configured: true,
        authorizationEpoch: "person-epoch",
        accessToken: opts.userToken ?? null,
      })
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd !== "connectors_http_request") return undefined
        const req = (args as { req: { url: string; headers: Record<string, string> } }).req
        if (req.url.includes("tenant_access_token")) return makeTatOkResp("t-bot")
        const resp =
          opts.userToken && req.headers["Authorization"] === `Bearer ${opts.userToken}`
            ? {
                status: 200,
                body: { code: 0, data: { items: [{ message_id: "om_1", chat_id: "oc_1" }] } },
              }
            : { status: opts.status ?? 400, body: { code: opts.botCode, msg: "no" } }
        return { status: resp.status, headers: {}, body: JSON.stringify(resp.body) }
      })
    }
    const personCalls = (token: string) =>
      mockInvoke.mock.calls.filter(
        ([cmd, args]: [string, unknown]) =>
          cmd === "connectors_http_request" &&
          (args as { req: { headers: Record<string, string> } }).req.headers["Authorization"] ===
            `Bearer ${token}`
      ).length

    // Every lookup is the bot's own: no person's authorization places a
    // message, even on a send-as-user adapter whose person could read it.
    it.each([
      [230027, 400],
      [230050, 400],
      [99991672, 400],
      [1, 403],
    ])(
      "cannot place it when the bot gets %s (HTTP %s), never asking as a person",
      async (botCode, status) => {
        const id = `lark-hidden-${botCode}-${status}`
        mockLookups({ botCode, status, userToken: `u-${botCode}` })
        const adapter = adapterAs(id, true)
        await expect(
          adapter.messageRoute!("om_1", "reply", { ...ref, adapterId: id })
        ).resolves.toBe("unknown")
        expect(personCalls(`u-${botCode}`)).toBe(0)
        expect(connectorsLarkUserAuth).not.toHaveBeenCalled()
      }
    )

    it("cannot place a person's message by a landed chat when the bot cannot read it", async () => {
      const id = "lark-hidden-dm"
      mockLookups({ botCode: 230027, userToken: "u-dm" })
      const adapter = adapterAs(id, true)
      const person = { platform: "lark" as const, adapterId: id, channelId: "ou_person" }
      await expect(adapter.messageRoute!("om_1", "reply", person)).resolves.toBe("unknown")
      await expect(
        adapter.messageRoute!("om_1", "reply", person, { landedChatIds: ["oc_1"] })
      ).resolves.toBe("unknown")
      expect(personCalls("u-dm")).toBe(0)
    })

    it("logs the missing scope once per adapter and asks again next time", async () => {
      const warn = jest.spyOn(loggers.network, "warn").mockImplementation(() => undefined)
      try {
        const id = "lark-hidden-noted"
        mockLookups({ botCode: 230027 })
        const adapter = adapterAs(id)
        for (let i = 0; i < 2; i++)
          await expect(
            adapter.messageRoute!("om_1", "reply", { ...ref, adapterId: id })
          ).resolves.toBe("unknown")
        const noted = warn.mock.calls.filter(([message]) =>
          String(message).includes("im:message.group_msg")
        )
        expect(noted).toEqual([[expect.any(String), { id, code: 230027 }]])
        // A hidden answer is not cached: once the scope is granted it places.
        expect(httpCallTo("/im/v1/messages/om_1")).toBeDefined()
        expect(
          mockInvoke.mock.calls.filter(
            ([cmd, args]: [string, unknown]) =>
              cmd === "connectors_http_request" &&
              (args as { req: { url: string } }).req.url.includes("/im/v1/messages/om_1")
          )
        ).toHaveLength(2)
      } finally {
        warn.mockRestore()
      }
    })

    it.each([230002, 230110])(
      "does not note a scope gap when the bot gets %s: Lark would refuse the delivery too",
      async (botCode) => {
        const warn = jest.spyOn(loggers.network, "warn").mockImplementation(() => undefined)
        try {
          const id = `lark-final-${botCode}`
          mockLookups({ botCode })
          await expect(
            adapterAs(id).messageRoute!("om_1", "reply", { ...ref, adapterId: id })
          ).resolves.toBe("unknown")
          expect(
            warn.mock.calls.some(([message]) => String(message).includes("im:message.group_msg"))
          ).toBe(false)
        } finally {
          warn.mockRestore()
        }
      }
    )
  })

  it("messageRoute() cannot place a message Lark refuses to return", async () => {
    mockHttp(() => ({ code: 230002, msg: "bot not in chat" }))
    await expect(
      makeAdapter().messageRoute!("om_1", "reply", {
        platform: "lark",
        adapterId: "lark-1",
        channelId: "oc_1",
      })
    ).resolves.toBe("unknown")
  })

  it("forwardMessage() with neither messageId nor messageIds returns a validation error (no HTTP)", async () => {
    mockHttp(() => ({ code: 0 }))
    const res = await makeAdapter().forwardMessage!({ target: "oc_dest" })
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe("validation")
    expect(res.error?.retryable).toBe(false)
    // The degenerate POST /im/v1/messages//forward must never be issued.
    expect(httpCallTo("/forward")).toBeUndefined()
  })

  it("getReadReceipt() walks page_token until exhausted and merges readers", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-rr")
      const page2 = url.includes("page_token=tok2")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: page2
            ? { items: [{ user_id: "ou_b", timestamp: "1700000002" }], has_more: false }
            : {
                items: [{ user_id: "ou_a", timestamp: "1700000001" }],
                has_more: true,
                page_token: "tok2",
              },
        }),
      }
    })
    const rr = await makeAdapter().getReadReceipt!("om_1")
    expect(rr.readers).toEqual([
      { userId: "ou_a", readAt: 1700000001 },
      { userId: "ou_b", readAt: 1700000002 },
    ])
    expect(rr.hasMore).toBe(false)
    const pages = mockInvoke.mock.calls.filter(
      ([cmd, args]: [string, unknown]) =>
        cmd === "connectors_http_request" &&
        (args as { req: { url: string } }).req.url.includes("read_users")
    )
    expect(pages).toHaveLength(2)
  })

  it("getReadReceipt() reports hasMore=true when the 10-page cap cuts the walk short", async () => {
    let readPages = 0
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-rr2")
      readPages++
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: {
            items: [{ user_id: `ou_${readPages}` }],
            has_more: true,
            page_token: `tok${readPages}`,
          },
        }),
      }
    })
    const rr = await makeAdapter().getReadReceipt!("om_1")
    expect(readPages).toBe(10)
    expect(rr.readers).toHaveLength(10)
    expect(rr.hasMore).toBe(true)
  })

  it("fetchHistory() normalises millisecond before/after values to seconds covering both ends", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-hist-ms")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ code: 0, data: { items: [], has_more: false } }),
      }
    })
    const events = []
    for await (const evt of makeAdapter().fetchHistory!("lark:lark-1:oc_chat_001", {
      after: "1714899900000",
      before: "1714900100123",
    })) {
      events.push(evt)
    }
    const historyCall = mockInvoke.mock.calls.find(
      ([cmd, args]: [string, { req?: { url?: string } }]) =>
        cmd === "connectors_http_request" && args.req?.url?.includes("/im/v1/messages")
    )
    const url = new URL((historyCall![1] as { req: { url: string } }).req.url)
    // ms-epoch inputs (> 10^12) are divided down, the end up to the next
    // second so the boundary's own second is not cut; seconds pass verbatim.
    expect(url.searchParams.get("start_time")).toBe("1714899900")
    expect(url.searchParams.get("end_time")).toBe("1714900101")
  })

  it("orders a page by its direction and keeps that order through the token chain", async () => {
    const queries: URLSearchParams[] = []
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = new URL((args as { req: { url: string } }).req.url)
      if (url.pathname.includes("tenant_access_token")) return makeTatOkResp("t-order")
      queries.push(url.searchParams)
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ code: 0, data: { items: [], has_more: true, page_token: "next" } }),
      }
    })
    const page = async (topicId: string | undefined, bounds: Record<string, number>) => {
      const target = {
        address: {
          conversationKey: "k",
          platform: "lark" as const,
          adapterId: "lark-1",
          scopeKind: "group" as const,
          containerId: "oc_1",
          ...(topicId ? { topicId } : {}),
        },
        conversationRef: { platform: "lark" as const, adapterId: "lark-1" },
        refreshedAt: 1,
      }
      const adapter = makeAdapter()
      const first = await adapter.fetchHistoryPage!(
        target,
        { kind: "timestamp", ...bounds },
        { max: 50 }
      )
      await adapter.fetchHistoryPage!(target, first.nextCursor, { max: 7 })
      return queries.splice(0).map((q) => [q.get("sort_type"), q.get("page_token")])
    }
    for (const topicId of [undefined, "omt_1"]) {
      expect(await page(topicId, { beforeTimestamp: 1714900000000 })).toEqual([
        ["ByCreateTimeDesc", null],
        ["ByCreateTimeDesc", "next"],
      ])
    }
    expect(await page(undefined, { afterTimestamp: 1714900000000 })).toEqual([
      [null, null],
      [null, "next"],
    ])
  })

  it("catches a long thread up from its newest message, not from its first (F08)", async () => {
    // 200 pages of history, two of them after the boundary; minutes apart, newest first.
    const PAGES = 200
    const boundary = 1714900000000
    const queries: URLSearchParams[] = []
    let roots = 0
    const item = (n: number) => ({
      message_id: `om_${n}`,
      chat_id: "oc_1",
      thread_id: "omt_1",
      root_id: "om_root",
      msg_type: "text",
      body: { content: JSON.stringify({ text: String(n) }) },
      create_time: String(boundary + n * 60_000),
      sender: { id: "ou_1", id_type: "open_id", sender_type: "user" },
    })
    mockHttp((raw) => {
      const url = new URL(raw)
      if (url.pathname.endsWith("/om_root")) {
        roots++
        const { root_id: _root, ...root } = item(-PAGES)
        return { code: 0, data: { items: [{ ...root, message_id: "om_root" }] } }
      }
      if (url.pathname.includes("/im/v1/chats/")) return { code: 0, data: { chat_mode: "group" } }
      queries.push(url.searchParams)
      const page = Number(url.searchParams.get("page_token") ?? 0)
      return {
        code: 0,
        data: {
          items: [item(4 - page * 2), item(3 - page * 2)],
          has_more: page < PAGES,
          page_token: String(page + 1),
        },
      }
    })
    const adapter = makeAdapter()
    const target = {
      address: {
        conversationKey: "lark:lark-1:oc_1:om_root",
        platform: "lark" as const,
        adapterId: "lark-1",
        scopeKind: "thread" as const,
        containerId: "oc_1",
        topicId: "om_root",
      },
      conversationRef: { platform: "lark" as const, adapterId: "lark-1" },
      refreshedAt: 1,
    }
    // A token an earlier build stored belongs to the oldest-first walk.
    const cursor = { kind: "timestamp" as const, afterTimestamp: boundary, pageToken: "old" }
    const page = await adapter.fetchHistoryPage!(target, cursor, { max: 50 })

    expect(page.events.map((event) => event.messageId)).toEqual([
      "om_0",
      "om_1",
      "om_2",
      "om_3",
      "om_4",
    ])
    expect(page.nextCursor).toBeUndefined()
    expect(queries.map((q) => [q.get("sort_type"), q.get("page_token")])).toEqual([
      ["ByCreateTimeDesc", null],
      ["ByCreateTimeDesc", "1"],
      ["ByCreateTimeDesc", "2"],
    ])
    // The thread's platform id does not change, so its root is asked for once.
    await adapter.fetchHistoryPage!(target, cursor, { max: 50 })
    expect(roots).toBe(1)
  })

  it("fetchHistoryPage() returns every fetched message its cursor moves past", async () => {
    mockHttp((url) =>
      url.includes("/im/v1/chats/")
        ? { code: 0, data: { chat_mode: "group" } }
        : {
            code: 0,
            data: {
              items: [3, 2, 1].map((n) => ({
                message_id: `om_${n}`,
                chat_id: "oc_1",
                msg_type: "text",
                body: { content: JSON.stringify({ text: String(n) }) },
                create_time: String(1714900000000 + n),
                sender: { id: "ou_1", id_type: "open_id", sender_type: "user" },
              })),
              has_more: true,
              page_token: "after-1",
            },
          }
    )
    const page = await makeAdapter().fetchHistoryPage!(
      {
        address: {
          conversationKey: "lark:lark-1:oc_1",
          platform: "lark",
          adapterId: "lark-1",
          scopeKind: "group",
          containerId: "oc_1",
        },
        conversationRef: { platform: "lark", adapterId: "lark-1" },
        refreshedAt: 1,
      },
      { kind: "timestamp", beforeTimestamp: 1714900000002 },
      { max: 1 }
    )
    // om_3 lies after the boundary, in the same second.
    expect(page.events.map((event) => event.messageId)).toEqual(["om_2", "om_1"])
  })

  it.each([undefined, {}, { data: {} }, "truncated"])(
    "never counts a 2xx without a message_id as a new message (%j)",
    async (body) => {
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "connectors_keyring_get") return null
        if (cmd !== "connectors_http_request") return undefined
        const url = (args as { req: { url: string } }).req.url
        if (url.includes("tenant_access_token")) return makeTatOkResp("t-unconfirmed")
        return {
          status: 200,
          headers: {},
          body:
            body === undefined ? "" : body === "truncated" ? '{"code":0,' : JSON.stringify(body),
        }
      })
      const unknown = { ok: false, error: { code: "delivery_unknown", retryable: false } }
      const adapter = makeAdapter()
      expect(
        await adapter.send(
          {
            conversationRef: { platform: "lark", adapterId: "lark-1", channelId: "oc_1" },
            segments: [{ type: "text", text: "hi" }],
            metadata: { idempotencyKey: "unconfirmed" },
          },
          { localAuthorization: LOCAL_PERSON_RUN }
        )
      ).toMatchObject(unknown)
      expect(await adapter.forwardMessage!({ messageId: "om_1", target: "oc_dest" })).toMatchObject(
        unknown
      )
    }
  )

  it("fetchHistory() never yields messages from the parent chat or another topic", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-topic-history")
      const item = (message_id: string, thread_id?: string) => ({
        message_id,
        chat_id: "oc_chat_001",
        chat_type: "group",
        msg_type: "text",
        body: { content: JSON.stringify({ text: message_id }) },
        create_time: "1714900000000",
        thread_id,
        deleted: false,
        sender: { id: "ou_hist_001", id_type: "open_id", sender_type: "user" },
      })
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: {
            items: [
              item("om-wanted", "omt-wanted"),
              item("om-other", "omt-other"),
              item("om-root"),
            ],
            has_more: false,
          },
        }),
      }
    })

    const events = []
    for await (const evt of makeAdapter().fetchHistory!("lark:lark-1:oc_chat_001:omt-wanted", {
      max: 50,
    })) {
      events.push(evt)
    }
    expect(events.map((event) => event.messageId)).toEqual(["om-wanted"])
  })

  it("fetchHistory() keeps each private thread in its own root conversation", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-p2p-history")
      const item = (message_id: string, thread_id?: string, root_id?: string) => ({
        message_id,
        chat_id: "oc_p2p_001",
        chat_type: "p2p",
        msg_type: "text",
        body: { content: JSON.stringify({ text: message_id }) },
        create_time: "1714900000000",
        thread_id,
        root_id,
        ...(root_id ? { parent_id: root_id } : {}),
        deleted: false,
        sender: { id: "ou_hist_001", id_type: "open_id", sender_type: "user" },
      })
      const isRootFetch = url.endsWith("/im/v1/messages/om_first")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: {
            items: isRootFetch
              ? [item("om_first", "omt_1")]
              : [
                  item("om_first", "omt_1"),
                  item("om_in_thread", "omt_1", "om_first"),
                  item("om_other", "omt_2"),
                  item("om_other_reply", "omt_2", "om_other"),
                ],
            has_more: false,
          },
        }),
      }
    })

    const events = []
    for await (const evt of makeAdapter().fetchHistory!("lark:lark-1:oc_p2p_001:om_first", {
      max: 50,
    })) {
      events.push(evt)
    }
    expect(events.map((event) => event.messageId)).toEqual(["om_first", "om_in_thread"])
    expect(
      events.every((event) => event.conversationKey === "lark:lark-1:oc_p2p_001:om_first")
    ).toBe(true)
    expect(events[1].conversationRef).toMatchObject({
      replyInThread: true,
      threadTs: "om_first",
      threadRootMessageId: "om_in_thread",
      channelKind: "private",
    })
  })

  it("fetchHistoryPage() preserves private scope when history omits chat_type", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-p2p-root")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: {
            items: [
              {
                message_id: "om_first",
                chat_id: "oc_p2p_001",
                msg_type: "text",
                body: { content: JSON.stringify({ text: "private root" }) },
                create_time: "1714900000000",
                sender: { id: "ou_hist_001", id_type: "open_id", sender_type: "user" },
              },
            ],
          },
        }),
      }
    })
    const page = await makeAdapter().fetchHistoryPage!(
      {
        address: {
          conversationKey: "lark:lark-1:oc_p2p_001:om_first",
          platform: "lark",
          adapterId: "lark-1",
          scopeKind: "private",
          containerId: "oc_p2p_001",
          topicId: "om_first",
        },
        conversationRef: { platform: "lark", adapterId: "lark-1", channelId: "oc_p2p_001" },
        refreshedAt: 1,
      },
      undefined,
      { max: 50 }
    )
    expect(page.events).toHaveLength(1)
    expect(page.events[0].channel.kind).toBe("private")
    expect(page.events[0].conversationRef.replyInThread).toBe(true)
  })

  it("fetchHistory() preserves private thread scope when history omits chat_type via chat_mode lookup (A14)", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-p2p-sdk")
      if (url.includes("/im/v1/chats/oc_p2p_001")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 0, data: { chat_mode: "p2p" } }),
        }
      }
      const item = (message_id: string, thread_id?: string, root_id?: string) => ({
        message_id,
        chat_id: "oc_p2p_001",
        // chat_type intentionally omitted (matching real Feishu /im/v1/messages)
        msg_type: "text",
        body: { content: JSON.stringify({ text: message_id }) },
        create_time: "1714900000000",
        thread_id,
        root_id,
        ...(root_id ? { parent_id: root_id } : {}),
        deleted: false,
        sender: { id: "ou_hist_001", id_type: "open_id", sender_type: "user" },
      })
      const isRootFetch = url.endsWith("/im/v1/messages/om_first")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: {
            items: isRootFetch
              ? [item("om_first", "omt_1")]
              : [item("om_first", "omt_1"), item("om_in_thread", "omt_1", "om_first")],
            has_more: false,
          },
        }),
      }
    })

    const events = []
    for await (const evt of makeAdapter().fetchHistory!("lark:lark-1:oc_p2p_001:om_first", {
      max: 50,
    })) {
      events.push(evt)
    }
    expect(events.map((e) => e.messageId)).toEqual(["om_first", "om_in_thread"])
    expect(events[0].channel.kind).toBe("private")
    expect(events[1].conversationRef).toMatchObject({
      channelKind: "private",
      replyInThread: true,
      threadTs: "om_first",
    })
  })

  it("fetchHistory() retains one flat private conversation with threaded replies off", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-p2p-flat")
      const item = (message_id: string, root_id?: string) => ({
        message_id,
        chat_id: "oc_p2p_001",
        chat_type: "p2p",
        msg_type: "text",
        body: { content: JSON.stringify({ text: message_id }) },
        create_time: "1714900000000",
        ...(root_id ? { root_id, thread_id: "omt_1", parent_id: root_id } : {}),
        sender: { id: "ou_hist_001", id_type: "open_id", sender_type: "user" },
      })
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          data: { items: [item("om_first"), item("om_reply", "om_first")], has_more: false },
        }),
      }
    })
    const events = []
    for await (const event of makeAdapter("long-connection", false).fetchHistory!(
      "lark:lark-1:oc_p2p_001",
      { max: 50 }
    )) {
      events.push(event)
    }
    expect(events.map((event) => event.messageId)).toEqual(["om_first", "om_reply"])
    expect(events.every((event) => event.conversationKey === "lark:lark-1:oc_p2p_001")).toBe(true)
  })

  it("fetchHistoryPage() uses the persisted target and preserves its timestamp page token", async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-page")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ code: 0, data: { items: [], has_more: true, page_token: "p2" } }),
      }
    })
    const target = {
      address: {
        conversationKey: "opaque-topic-key",
        platform: "lark" as const,
        adapterId: "lark-1",
        scopeKind: "thread" as const,
        containerId: "oc_target",
        topicId: "omt_target",
      },
      conversationRef: { platform: "lark" as const, adapterId: "lark-1" },
      refreshedAt: 1,
    }
    const page = await makeAdapter().fetchHistoryPage!(
      target,
      { kind: "timestamp", beforeTimestamp: 1714900000000, pageToken: "p1" },
      { max: 50 }
    )
    const historyCall = mockInvoke.mock.calls.find(
      ([cmd, args]: [string, { req?: { url?: string } }]) =>
        cmd === "connectors_http_request" && args.req?.url?.includes("/im/v1/messages")
    )
    const url = new URL((historyCall![1] as { req: { url: string } }).req.url)
    expect(url.searchParams.get("container_id_type")).toBe("thread")
    expect(url.searchParams.get("container_id")).toBe("omt_target")
    expect(url.searchParams.has("end_time")).toBe(false)
    expect(url.searchParams.get("page_token")).toBe("p1")
    expect(page.nextCursor).toEqual({
      kind: "timestamp",
      afterTimestamp: undefined,
      beforeTimestamp: 1714900000000,
      pageToken: "p2",
    })
    await expect(
      makeAdapter().fetchHistoryPage!(
        target,
        { kind: "message_id", beforeMessageId: "om_1" },
        {
          max: 50,
        }
      )
    ).rejects.toThrow(/message ids are not timestamps/)
  })

  it.each([true, false])(
    "recovers managed thread history (allocated thread: %s)",
    async (allocated) => {
      const root = {
        message_id: "om_root",
        chat_id: "oc_chat",
        msg_type: "text",
        body: { content: JSON.stringify({ text: "root" }) },
        create_time: "1714900000000",
        sender: { id: "ou_user", id_type: "open_id", sender_type: "user" },
        ...(allocated ? { thread_id: "omt_real" } : {}),
      }
      const historyUrls: URL[] = []
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "connectors_keyring_get") return null
        if (cmd !== "connectors_http_request") return undefined
        const url = new URL((args as { req: { url: string } }).req.url)
        if (url.pathname.includes("tenant_access_token")) return makeTatOkResp("t-managed")
        if (url.pathname.includes("/im/v1/chats/")) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ code: 0, data: { chat_mode: "group" } }),
          }
        }
        historyUrls.push(url)
        const items = url.pathname.endsWith("/om_root")
          ? [root]
          : [
              {
                ...root,
                message_id: "om_later",
                root_id: "om_root",
                parent_id: "om_reply",
                create_time: "1714900003000",
              },
              {
                ...root,
                message_id: "om_reply",
                root_id: "om_root",
                parent_id: "om_root",
                create_time: "1714900001000",
              },
              root,
            ]
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 0, data: { items, has_more: false } }),
        }
      })
      const events = []
      for await (const event of makeAdapter().fetchHistory!("lark:lark-1:oc_chat:om_root", {
        after: "1714900000000",
        before: "1714900002000",
      }))
        events.push(event)
      expect(events.map((event) => event.messageId)).toEqual(
        allocated ? ["om_root", "om_reply"] : ["om_root"]
      )
      expect(historyUrls[0].pathname).toBe("/open-apis/im/v1/messages/om_root")
      expect(historyUrls).toHaveLength(allocated ? 2 : 1)
      if (allocated) {
        expect(historyUrls[1].searchParams.get("container_id_type")).toBe("thread")
        expect(historyUrls[1].searchParams.get("container_id")).toBe("omt_real")
        expect(historyUrls[1].searchParams.has("start_time")).toBe(false)
        expect(historyUrls[1].searchParams.has("end_time")).toBe(false)
      }
    }
  )

  // ── outbound error classification (retryability contract) ──
  const send400 = (
    body: Record<string, unknown>,
    status = 400,
    headers: Record<string, string> = {}
  ) => {
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) return makeTatOkResp("t-err")
      return { status, headers, body: JSON.stringify(body) }
    })
  }
  const sendReq = {
    conversationRef: { platform: "lark" as const, adapterId: "lark-1", channelId: "oc_chat_e" },
    segments: [{ type: "text" as const, text: "x" }],
    metadata: { idempotencyKey: "ke" },
  }

  const templateRequest = () => ({
    ...sendReq,
    replyTo: { messageId: "om_original" },
    conversationRef: { ...sendReq.conversationRef, threadTs: "omt_thread" },
    segments: [
      {
        type: "card" as const,
        card: {
          kind: "lark" as const,
          payload: {
            type: "template",
            data: {
              template_id: "AA_template",
              template_version_name: "1.0.0",
              template_variable: { answer: "Answer" },
            },
            fallback: {
              schema: "2.0",
              body: { elements: [{ tag: "markdown", content: "Answer" }] },
            },
          },
        },
      },
    ],
  })

  it("wires private group card delivery and deletion without public sends", async () => {
    const calls: Array<{ url: string; body?: string }> = []
    mockInvoke.mockImplementation(
      async (cmd: string, args: { req?: { url: string; body?: string } }) => {
        if (cmd !== "connectors_http_request") return null
        const req = args.req!
        if (req.url.includes("tenant_access_token")) return makeTatOkResp()
        calls.push(req)
        return req.url.includes("/chats/")
          ? {
              status: 200,
              headers: {},
              body: JSON.stringify({ code: 0, data: { chat_mode: "group", chat_type: "private" } }),
            }
          : makeSendOkResp()
      }
    )
    const adapter = makeAdapter()
    const request = templateRequest()
    const result = await adapter.send({
      ...request,
      replyTo: undefined,
      conversationRef: { ...sendReq.conversationRef },
      metadata: { idempotencyKey: "private-1", larkEphemeral: { recipientOpenId: "ou_recipient" } },
    })
    expect(result).toMatchObject({ ok: true, platformMessageId: "om_resp_001" })
    const send = calls.find((call) => call.url.endsWith("/ephemeral/v1/send"))
    expect(JSON.parse(send!.body!)).toMatchObject({
      chat_id: "oc_chat_e",
      open_id: "ou_recipient",
      msg_type: "interactive",
      card: { type: "template" },
    })
    expect(JSON.parse(send!.body!).card.fallback).toBeUndefined()
    expect(calls.some((call) => call.url.includes("/messages"))).toBe(false)
    await adapter.deleteEphemeralCard!("om_resp_001")
    expect(calls.at(-1)?.url).toContain("/ephemeral/v1/delete")
  })

  it("sends a versioned result template without its internal fallback, preserving topic routing", async () => {
    const sent: Array<{ url: string; body: string }> = []
    mockInvoke.mockImplementation(
      async (cmd: string, args: { req?: { url: string; body: string } }) => {
        if (cmd !== "connectors_http_request") return null
        if (args.req!.url.includes("tenant_access_token")) return makeTatOkResp()
        sent.push(args.req!)
        return makeSendOkResp()
      }
    )
    expect((await makeAdapter().send(templateRequest())).ok).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0].url).toContain("/messages/om_original/reply")
    const body = JSON.parse(sent[0].body)
    expect(body.reply_in_thread).toBe(true)
    expect(JSON.parse(body.content)).toEqual({
      type: "template",
      data: templateRequest().segments[0].card.payload.data,
    })
  })

  it("falls back only after an explicit template rejection, retaining the delivery UUID", async () => {
    const bodies: Array<Record<string, unknown>> = []
    mockInvoke.mockImplementation(
      async (cmd: string, args: { req?: { url: string; body: string } }) => {
        if (cmd !== "connectors_http_request") return null
        if (args.req!.url.includes("tenant_access_token")) return makeTatOkResp()
        bodies.push(JSON.parse(args.req!.body))
        return bodies.length === 1
          ? {
              status: 400,
              headers: {},
              body: JSON.stringify({ code: 230099, msg: "invalid template" }),
            }
          : makeSendOkResp()
      }
    )
    const result = await makeAdapter().send(templateRequest())
    expect(result).toMatchObject({ ok: true, platformMessageId: "om_resp_001" })
    expect(bodies).toHaveLength(2)
    expect(bodies[0].uuid).toBe(bodies[1].uuid)
    expect(JSON.parse(bodies[1].content as string).schema).toBe("2.0")
  })

  it("preserves surrounding text when a templated result is part of a mixed reply", async () => {
    const calls: Array<{ url: string; body: string }> = []
    mockInvoke.mockImplementation(
      async (cmd: string, args: { req?: { url: string; body: string } }) => {
        if (cmd !== "connectors_http_request") return null
        if (args.req!.url.includes("tenant_access_token")) return makeTatOkResp()
        calls.push(args.req!)
        return makeSendOkResp()
      }
    )
    const req = templateRequest()
    const result = await makeAdapter().send({
      ...req,
      segments: [{ type: "text", text: "Context" }, ...req.segments],
    })
    expect(result).toMatchObject({
      ok: true,
      downgrades: [{ reason: "lark_result_template_mixed_content" }],
    })
    expect(calls).toHaveLength(1)
    const card = JSON.parse(JSON.parse(calls[0].body).content)
    expect(card.body.elements.map((element: { content?: string }) => element.content)).toEqual([
      "Context",
      "Answer",
    ])
  })

  it.each([
    [403, 99991672, "auth_failed"],
    [429, 99991400, "rate_limited"],
    [502, 0, "platform_5xx"],
    [400, 230002, "platform_4xx"],
  ])("does not replace a template after HTTP %s code %s", async (status, code, expected) => {
    send400({ code, msg: "rejected" }, status)
    expect((await makeAdapter().send(templateRequest())).error?.code).toBe(expected)
    const calls = mockInvoke.mock.calls.filter(
      ([cmd, args]) =>
        cmd === "connectors_http_request" &&
        (args as { req: { url: string } }).req.url.includes("/messages/")
    )
    expect(calls).toHaveLength(1)
  })

  it("send() maps a 4xx business error (invalid receive_id) to non-retryable platform_4xx", async () => {
    send400({ code: 230002, msg: "invalid receive_id" })
    const res = await makeAdapter().send(sendReq)
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe("platform_4xx")
    expect(res.error?.retryable).toBe(false)
    // The Lark code must be diagnosable from the message.
    expect(res.error?.message).toContain("230002")
  })

  it("send() maps permission code 99991672 to non-retryable auth_failed", async () => {
    send400({ code: 99991672, msg: "permission denied" }, 403)
    const res = await makeAdapter().send(sendReq)
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe("auth_failed")
    expect(res.error?.retryable).toBe(false)
  })

  it("send() maps HTTP 429 to retryable rate_limited", async () => {
    send400({ code: 99991400, msg: "frequency limit" }, 429)
    const res = await makeAdapter().send(sendReq)
    expect(res.error?.code).toBe("rate_limited")
    expect(res.error?.retryable).toBe(true)
  })

  it.each([429, 400, 200])("send() preserves the rate-limit wait for HTTP %s", async (status) => {
    send400({ code: 99991400, msg: "frequency limit" }, status, {
      "X-Ogw-Ratelimit-Reset": "52",
    })
    expect((await makeAdapter().send(sendReq)).error).toMatchObject({
      code: "rate_limited",
      retryable: true,
      retryAfterMs: 52_000,
    })
  })

  it("send() keeps 5xx retryable as platform_5xx", async () => {
    send400({ msg: "internal error" }, 502)
    const res = await makeAdapter().send(sendReq)
    expect(res.error?.code).toBe("platform_5xx")
    expect(res.error?.retryable).toBe(true)
  })

  it("send() maps transport-level failures (Rust bridge throw) to retryable network", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd === "connectors_http_request") throw new Error("connection reset")
      return undefined
    })
    const res = await makeAdapter().send(sendReq)
    expect(res.error?.code).toBe("network")
    expect(res.error?.retryable).toBe(true)
  })

  it("edit() classifies 4xx as non-retryable too", async () => {
    send400({ code: 230099, msg: "card schema reject" })
    const res = await makeAdapter().edit!("om_e1", sendReq)
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe("platform_4xx")
    expect(res.error?.retryable).toBe(false)
  })

  it("send() refreshes the TAT once when a 400 body carries code 99991663", async () => {
    // The Lark code rides inside the 400 body — before the fix sendHttp threw
    // LarkApiError{code:null}, isLarkTatInvalidation missed it, and the main
    // send path never refreshed the token.
    let tatFetches = 0
    let sendAttempts = 0
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_keyring_get") return null
      if (cmd !== "connectors_http_request") return undefined
      const url = (args as { req: { url: string } }).req.url
      if (url.includes("tenant_access_token")) {
        tatFetches++
        return makeTatOkResp(`t-refresh-${tatFetches}`)
      }
      sendAttempts++
      if (sendAttempts === 1) {
        return {
          status: 400,
          headers: {},
          body: JSON.stringify({ code: 99991663, msg: "invalid access_token" }),
        }
      }
      return makeSendOkResp()
    })
    // Unique creds so the module-level TAT cache is cold for this test.
    const adapter = createLarkAdapter({
      id: "lark-tat-400",
      displayName: "TAT 400 Bot",
      appId: async () => "cli_tat_400",
      appSecret: async () => "secret_tat_400",
      verificationToken: async () => "token",
      selfBotOpenId: "ou_bot",
      transport: "long-connection",
    })
    const res = await adapter.send(sendReq)
    expect(res.ok).toBe(true)
    expect(sendAttempts).toBe(2) // failed once, retried once after refresh
    expect(tatFetches).toBe(2) // initial token + refreshed token
  })

  it("IM04: WS reconnect status triggers history recovery and updates health state", async () => {
    mockRecoverHistory.mockClear()
    const handlers = new Map<string, (e: { payload: unknown }) => void>()
    mockListen.mockImplementation(async (topic: string, cb: (e: { payload: unknown }) => void) => {
      handlers.set(topic, cb)
      return jest.fn()
    })
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_lark_ws_open") {
        return (args as { handleId?: string } | undefined)?.handleId ?? "ws-h1"
      }
      return undefined
    })

    const adapter = createLarkAdapter({
      id: "lark-im04-ws",
      displayName: "IM04 Bot",
      appId: async () => "cli_im04",
      appSecret: async () => "sec_im04",
      verificationToken: async () => "tok",
      selfBotOpenId: "ou_bot",
      transport: "long-connection",
    })
    const { ctx } = makeCtx()
    await adapter.start(ctx)
    await new Promise((r) => setTimeout(r, 20))

    const statusTopic = Array.from(handlers.keys()).find((k) => k.endsWith("/status"))
    expect(statusTopic).toBeDefined()
    const pushStatus = handlers.get(statusTopic!)!

    // Initial connect → running, no reconnect backfill.
    pushStatus({ payload: { state: "connected", reconnected: false, attempt: 0 } })
    expect(adapter.health().state).toBe("running")
    expect(mockRecoverHistory).not.toHaveBeenCalled()

    // Reconnecting → degraded.
    pushStatus({ payload: { state: "reconnecting", attempt: 1, reason: "ws closed" } })
    expect(adapter.health().state).toBe("degraded")

    // Reconnected → running + triggers history backfill for this adapter.
    pushStatus({ payload: { state: "connected", reconnected: true, attempt: 1 } })
    expect(adapter.health().state).toBe("running")
    expect(mockRecoverHistory).toHaveBeenCalledWith({ adapterId: "lark-im04-ws" })

    await adapter.stop()
  })

  it("IM11: resolves real conversationKey, target message, emoji, and originEventId on inbound reaction", async () => {
    const handlers = new Map<string, (e: { payload: unknown }) => void>()
    mockListen.mockImplementation(async (topic: string, cb: (e: { payload: unknown }) => void) => {
      handlers.set(topic, cb)
      return jest.fn()
    })
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_lark_ws_open") {
        return (args as { handleId?: string } | undefined)?.handleId ?? "ws-im11"
      }
      if (cmd === "connectors_http_request") {
        const url = (args as { req: { url: string } }).req.url
        if (url.includes("tenant_access_token")) return makeTatOkResp("t-im11")
        if (url.includes("/im/v1/messages/om_target_99")) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    message_id: "om_target_99",
                    chat_id: "oc_real_group_99",
                    root_id: "om_root_99",
                  },
                ],
              },
            }),
          }
        }
      }
      return undefined
    })

    const adapter = createLarkAdapter({
      id: "lark-im11-react",
      displayName: "IM11 Bot",
      appId: async () => "cli_im11",
      appSecret: async () => "sec_im11",
      verificationToken: async () => "tok",
      selfBotOpenId: "ou_bot",
      transport: "long-connection",
    })
    const { ctx, emitted } = makeCtx()
    await adapter.start(ctx)
    await new Promise((r) => setTimeout(r, 20))

    const eventTopic = Array.from(handlers.keys()).find((k) => k.endsWith("/event"))!
    handlers.get(eventTopic)!({
      payload: JSON.stringify({
        schema: "2.0",
        header: {
          event_id: "evt_im11_react_1",
          event_type: "im.message.reaction.created_v1",
          create_time: String(Date.now()),
        },
        event: {
          message_id: "om_target_99",
          reaction_type: { emoji_type: "THUMBSUP" },
          operator_type: "user",
          user_id: { open_id: "ou_user_99" },
        },
      }),
    })

    await new Promise((r) => setTimeout(r, 40))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      kind: "system",
      systemKind: "reaction_added",
      originEventId: "evt_im11_react_1",
      replacesMessageId: "om_target_99",
      conversationKey: "lark:lark-im11-react:oc_real_group_99:om_root_99",
      segments: [{ type: "emoji", code: "THUMBSUP" }],
    })
    await adapter.stop()
  })
})

describe("Lark adapter IM07, IM09 & A17 regressions", () => {
  it("classifies Feishu chat rate-limit codes 230020 and 11232 as retryable rate_limited (IM07)", async () => {
    for (const code of [230020, 11232]) {
      mockInvoke.mockResolvedValueOnce(makeTatOkResp(`t-im07-${code}`)).mockResolvedValueOnce({
        status: 400,
        headers: { "x-ogw-ratelimit-reset": "5" },
        body: JSON.stringify({ code, msg: "frequency limit" }),
      })
      const adapter = createLarkAdapter({
        id: `lark-im07-${code}`,
        displayName: "IM07 Bot",
        appId: async () => `cli_im07_${code}`,
        appSecret: async () => "sec",
        verificationToken: async () => "tok",
        selfBotOpenId: "ou_bot",
        transport: "webhook",
      })
      const result = await adapter.send({
        conversationRef: { platform: "lark", adapterId: `lark-im07-${code}`, channelId: "oc_1" },
        segments: [{ type: "text", text: "hi" }],
        metadata: { idempotencyKey: `k-${code}` },
      })
      expect(result).toMatchObject({
        ok: false,
        error: { code: "rate_limited", retryable: true, retryAfterMs: 5000 },
      })
    }
  })

  it("does not mark unattempted slash commands as managed after a write-scope break (IM09)", async () => {
    mockGetAdapterInstance.mockResolvedValue({
      id: "lark-im09-slash",
      type: "lark",
      settings: { larkNativeSlash: true },
    })
    mockPatchAdapterInstanceSettings.mockClear()
    mockListen.mockResolvedValue(jest.fn())
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_http_request") {
        const req = (args as { req: { url: string; method: string } }).req
        if (req.url.includes("tenant_access_token")) return makeTatOkResp("tat-im09")
        if (req.url.includes("/app_slash_commands") && req.method === "GET") {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ code: 0, data: { items: [] } }),
          }
        }
        if (req.url.includes("/app_slash_commands") && req.method === "POST") {
          return {
            status: 403,
            headers: {},
            body: JSON.stringify({ code: 99991672, msg: "missing write scope" }),
          }
        }
      }
      return undefined
    })

    const adapter = createLarkAdapter({
      id: "lark-im09-slash",
      displayName: "IM09 Slash Bot",
      appId: async () => "cli_im09_slash",
      appSecret: async () => "sec",
      verificationToken: async () => "tok",
      selfBotOpenId: "ou_bot",
      transport: "webhook",
    })
    await adapter.start(makeCtx().ctx)
    await new Promise((r) => setTimeout(r, 30))

    expect(mockPatchAdapterInstanceSettings).toHaveBeenCalledWith("lark-im09-slash", {
      larkManagedSlashCommands: [],
      larkManagedSlashCommandIds: {},
      larkSlashRevokePending: false,
    })
    await adapter.stop()
  })

  it("splits mixed text+image and card+file outbound payloads into ordered native Feishu deliveries (A17)", async () => {
    expect(
      partitionLarkDeliveryBatches([
        { type: "text", text: "See attached" },
        { type: "image", url: "img_v3_1" },
      ])
    ).toEqual([[{ type: "text", text: "See attached" }], [{ type: "image", url: "img_v3_1" }]])

    expect(
      partitionLarkDeliveryBatches([
        { type: "markdown", md: "**Report**" },
        { type: "image", url: "img_v3_inline" },
        {
          type: "file",
          url: "file_v3_1",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 12,
        },
      ])
    ).toEqual([
      [
        { type: "markdown", md: "**Report**" },
        { type: "image", url: "img_v3_inline" },
      ],
      [
        {
          type: "file",
          url: "file_v3_1",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 12,
        },
      ],
    ])

    const sentPayloads: Array<{ msg_type: string; content: string; uuid: string }> = []
    mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "connectors_lark_upload_image") return "img_uploaded_1"
      if (cmd === "connectors_lark_upload_file") return "file_uploaded_1"
      if (cmd === "connectors_http_request") {
        const req = (args as { req: { url: string; body?: string } }).req
        if (req.url.includes("tenant_access_token")) return makeTatOkResp("tat-a17")
        if (req.url.includes("/im/v1/messages")) {
          sentPayloads.push(JSON.parse(req.body!))
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              code: 0,
              data: { message_id: `om_a17_${sentPayloads.length}` },
            }),
          }
        }
      }
      return undefined
    })

    const adapter = createLarkAdapter({
      id: "lark-a17",
      displayName: "A17 Bot",
      appId: async () => "cli_a17",
      appSecret: async () => "sec",
      verificationToken: async () => "tok",
      selfBotOpenId: "ou_bot",
      transport: "webhook",
    })

    // Case 1: [text, image] → text message + native image message (not "[image]" placeholder)
    const res1 = await adapter.send({
      conversationRef: { platform: "lark", adapterId: "lark-a17", channelId: "oc_a17" },
      segments: [
        { type: "text", text: "Here is the screenshot" },
        { type: "image", url: "https://cdn.example.com/screen.png" },
      ],
      metadata: { idempotencyKey: "k-a17-1" },
    })
    expect(res1).toMatchObject({ ok: true, platformMessageId: "om_a17_1" })
    expect(sentPayloads.map((p) => p.msg_type)).toEqual(["text", "image"])
    expect(JSON.parse(sentPayloads[0].content)).toEqual({ text: "Here is the screenshot" })
    expect(JSON.parse(sentPayloads[1].content)).toEqual({ image_key: "img_uploaded_1" })
    expect(sentPayloads[0].uuid).not.toBe(sentPayloads[1].uuid)

    sentPayloads.length = 0
    const resumed = await adapter.send(
      {
        conversationRef: { platform: "lark", adapterId: "lark-a17", channelId: "oc_a17" },
        segments: [
          { type: "text", text: "Here is the screenshot" },
          { type: "image", url: "https://cdn.example.com/screen.png" },
        ],
        metadata: { idempotencyKey: "k-a17-1" },
      },
      { deliveredParts: [{ id: "om_already" }] }
    )
    expect(resumed.platformMessageId).toBe("om_already")
    expect(sentPayloads.map((p) => p.msg_type)).toEqual(["image"])

    // The second part failed in the first process. Only durable receipts
    // are passed to the next adapter instance.
    const send = mockInvoke.getMockImplementation()!
    sentPayloads.length = 0
    mockInvoke.mockImplementation(async (cmd, args) => {
      if (
        cmd === "connectors_http_request" &&
        args.req.url.includes("/im/v1/messages") &&
        sentPayloads.length === 1
      )
        return {
          status: 429,
          headers: {},
          body: JSON.stringify({ code: 99991400, msg: "rate limited" }),
        }
      return send(cmd, args)
    })
    const partial = {
      conversationRef: { platform: "lark" as const, adapterId: "lark-a17", channelId: "oc_a17" },
      segments: [
        { type: "text" as const, text: "first" },
        { type: "image" as const, url: "img_v3_key" },
      ],
      metadata: { idempotencyKey: "partial" },
    }
    const parts: Array<{ id?: string }> = []
    const onPartDelivered = async (part: { id?: string }) => {
      parts.push(part)
    }
    expect((await adapter.send(partial, { onPartDelivered })).error?.retryable).toBe(true)
    expect(parts).toEqual([{ id: "om_a17_1" }])
    mockInvoke.mockImplementation(send)
    const restarted = createLarkAdapter({
      id: "lark-a17",
      displayName: "A17 Bot",
      appId: async () => "cli_a17",
      appSecret: async () => "sec",
      verificationToken: async () => "tok",
      selfBotOpenId: "ou_bot",
      transport: "webhook",
    })
    expect(
      await restarted.send(partial, { onPartDelivered, deliveredParts: [...parts] })
    ).toMatchObject({ ok: true, platformMessageId: "om_a17_1" })
    expect(sentPayloads.map((p) => p.msg_type)).toEqual(["text", "image"])
    expect(parts.map((p) => p.id)).toEqual(["om_a17_1", "om_a17_2"])

    // Case 2: [markdown, file] → interactive card + native file message (not "[file]" placeholder)
    sentPayloads.length = 0
    const res2 = await adapter.send({
      conversationRef: { platform: "lark", adapterId: "lark-a17", channelId: "oc_a17" },
      segments: [
        { type: "markdown", md: "## Summary" },
        {
          type: "file",
          url: "https://cdn.example.com/report.pdf",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 42,
        },
      ],
      metadata: { idempotencyKey: "k-a17-2" },
    })
    expect(res2.ok).toBe(true)
    expect(sentPayloads.map((p) => p.msg_type)).toEqual(["interactive", "file"])
    expect(sentPayloads[0].content).not.toContain("[file]")
    expect(JSON.parse(sentPayloads[1].content)).toEqual({
      file_key: "file_uploaded_1",
      file_name: "report.pdf",
    })
  })
})
