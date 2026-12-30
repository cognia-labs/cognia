/**
 * Coverage for the production `AdapterContext` factory.
 *
 * Verifies the wired Tauri command shims, the bus.emit pass-through,
 * and that the helper is shape-compatible with the
 * `AdapterContext` interface adapters implement against.
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { invoke } from "@tauri-apps/api/core"
import { buildAdapterContext } from "./adapter-context"
import type { ConnectorBus } from "./bus"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"

const mockInvoke = invoke as jest.Mock

describe("buildAdapterContext", () => {
  it("lets any native receiver request strict acceptance without platform-specific dispatch", async () => {
    const bus = makeBus(),
      controller = new AbortController()
    const ctx = buildAdapterContext({ adapterId: "a", signal: controller.signal, bus })
    const event = makeEvent()
    ;(bus.dispatchInboundFull as jest.Mock).mockRejectedValueOnce(new Error("capture failed"))
    await expect(ctx.emit(event, { requireAcceptance: true })).rejects.toThrow("capture failed")
    expect(bus.dispatchInboundFull).toHaveBeenCalledWith(event, { requireAcceptance: true })
  })
  beforeEach(() => {
    mockInvoke.mockReset()
  })

  function makeBus(): ConnectorBus {
    const dispatched: NormalizedInboundEvent[] = []
    const bus = {
      dispatchInboundFull: jest.fn(async (event: NormalizedInboundEvent) => {
        dispatched.push(event)
      }),
    } as unknown as ConnectorBus
    ;(bus as unknown as { __dispatched: NormalizedInboundEvent[] }).__dispatched = dispatched
    return bus
  }

  function makeEvent(): NormalizedInboundEvent {
    return {
      platform: "lark",
      adapterId: "lark-1",
      selfId: "bot",
      messageId: "om_1",
      conversationRef: { platform: "lark", adapterId: "lark-1", chatId: "oc_x" },
      conversationKey: "lark:lark-1:oc_x",
      sender: {
        id: "lark:lark-1:ou_y",
        platform: "lark",
        adapterId: "lark-1",
        remoteUserId: "ou_y",
      },
      channel: { id: "oc_x", kind: "group" },
      segments: [{ type: "text", text: "hi" }],
      plainText: "hi",
      mentions: { selfMentioned: true, users: [] },
      timestamp: 0,
      raw: {},
    }
  }

  it("emit routes events through bus.dispatchInboundFull", async () => {
    const bus = makeBus()
    const ac = new AbortController()
    const ctx = buildAdapterContext({
      adapterId: "tg-1",
      signal: ac.signal,
      bus,
    })
    const event = { ...makeEvent(), platform: "telegram" as const, adapterId: "tg-1" }
    await ctx.emit(event)
    expect(
      (bus as unknown as { dispatchInboundFull: jest.Mock }).dispatchInboundFull
    ).toHaveBeenCalledWith(event, { requireAcceptance: true })
  })

  it("adapterId + signal pass through verbatim", () => {
    const bus = makeBus()
    const ac = new AbortController()
    const ctx = buildAdapterContext({
      adapterId: "lark-2",
      signal: ac.signal,
      bus,
    })
    expect(ctx.adapterId).toBe("lark-2")
    expect(ctx.signal).toBe(ac.signal)
  })

  it.each([
    "wechat-personal",
    "wechat-oa",
    "lark",
    "telegram",
    "matrix",
    "discord",
    "slack",
  ] as const)(
    "requires durable acceptance for %s and rejects an aborted receiver",
    async (platform) => {
      const bus = makeBus()
      const ac = new AbortController()
      const ctx = buildAdapterContext({ adapterId: "wechat", signal: ac.signal, bus })
      const event = { ...makeEvent(), platform }
      await ctx.emit(event)
      expect(bus.dispatchInboundFull).toHaveBeenCalledWith(event, { requireAcceptance: true })
      ;(bus.dispatchInboundFull as jest.Mock).mockClear()
      ac.abort()
      await expect(ctx.emit(event)).rejects.toMatchObject({ name: "AbortError" })
      expect(bus.dispatchInboundFull).not.toHaveBeenCalled()
    }
  )

  it("publicBaseUrl returns the row URL when supplied", async () => {
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-3",
      signal: new AbortController().signal,
      bus,
      publicUrl: "https://example.com/lark",
    })
    expect(await ctx.tauri.publicBaseUrl()).toBe("https://example.com/lark")
  })

  it("publicBaseUrl returns null when no row URL is configured", async () => {
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-4",
      signal: new AbortController().signal,
      bus,
    })
    expect(await ctx.tauri.publicBaseUrl()).toBeNull()
  })

  it("httpRequest delegates to connectors_http_request", async () => {
    mockInvoke.mockResolvedValueOnce({ status: 200, headers: {}, body: "{}" })
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-5",
      signal: new AbortController().signal,
      bus,
    })
    const resp = await ctx.tauri.httpRequest({ url: "https://x/y", method: "GET" })
    expect(resp.status).toBe(200)
    expect(mockInvoke).toHaveBeenCalledWith("connectors_http_request", {
      req: { url: "https://x/y", method: "GET" },
    })
  })

  it("openWs builds a TauriWsHandle wired to send/close commands", async () => {
    mockInvoke
      .mockResolvedValueOnce("ws-handle-1") // open
      .mockResolvedValueOnce(undefined) // send
      .mockResolvedValueOnce(undefined) // close
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-6",
      signal: new AbortController().signal,
      bus,
    })
    const handle = await ctx.tauri.openWs({ url: "wss://x" })
    expect(handle.id).toBe("ws-handle-1")
    await handle.send("hello")
    await handle.close()
    expect(mockInvoke).toHaveBeenNthCalledWith(1, "connectors_ws_open", {
      url: "wss://x",
      headers: undefined,
    })
    expect(mockInvoke).toHaveBeenNthCalledWith(2, "connectors_ws_send", {
      handleId: "ws-handle-1",
      data: "hello",
    })
    expect(mockInvoke).toHaveBeenNthCalledWith(3, "connectors_ws_close", {
      handleId: "ws-handle-1",
    })
  })

  const restoreDb = setupDbTestFixture({ seeded: false })

  it("does not reuse an adapter context in a newly activated database", async () => {
    await restoreDb()
    const ctx = buildAdapterContext({
      adapterId: "lark-7",
      signal: new AbortController().signal,
      bus: makeBus(),
    })
    activateAccountDatabase("other-account")
    try {
      await expect(ctx.tauri.fetchAttachment("lark-7", "ref")).rejects.toMatchObject({
        code: "database_scope_changed",
      })
      expect(mockInvoke).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("fetchAttachment returns a cache handle, never a path to plaintext", async () => {
    await restoreDb()
    const cacheKey = "a".repeat(64)
    mockInvoke.mockResolvedValueOnce({
      cacheKey,
      remoteRef: "rr-1",
      sizeBytes: 128,
      createdAt: 1,
      lastAccessedAt: 1,
      cached: false,
    })
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-7",
      signal: new AbortController().signal,
      bus,
    })
    mockInvoke.mockResolvedValueOnce({ deleted: [], failed: [], freedBytes: 0 })
    const ref = await ctx.tauri.fetchAttachment("lark-7", "rr-1")
    expect(await getDb().connectorAttachments.get("lark-7:rr-1")).toMatchObject({
      cacheKey,
      sizeBytes: 128,
    })
    // The cache holds ciphertext only — an adapter that treated `localUrl` as
    // a readable file would be reading a file that no longer exists.
    expect(ref).toEqual({
      localUrl: `cognia-attachment:${cacheKey}`,
      remoteRef: "rr-1",
      cacheKey,
    })
    expect(mockInvoke).toHaveBeenCalledWith("connectors_attachment_fetch", {
      cacheScope: expect.any(String),
      adapterId: "lark-7",
      remoteRef: "rr-1",
      sourceUrl: "rr-1",
      headers: undefined,
      ttlMs: undefined,
    })
  })

  it("secrets.get/set/delete/list wrap the keyring commands", async () => {
    mockInvoke
      .mockResolvedValueOnce("the-value") // get
      .mockResolvedValueOnce(undefined) // set
      .mockResolvedValueOnce(undefined) // delete
      .mockResolvedValueOnce(["a", "b"]) // list
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-8",
      signal: new AbortController().signal,
      bus,
      credentialAccounts: ["appId", "appSecret"],
    })
    expect(await ctx.secrets.get("appSecret")).toBe("the-value")
    await ctx.secrets.set("appSecret", "v")
    await ctx.secrets.delete("appSecret")
    expect(await ctx.secrets.list()).toEqual(["a", "b"])
    expect(mockInvoke).toHaveBeenNthCalledWith(1, "connectors_keyring_get", {
      adapterId: "lark-8",
      credential: "appSecret",
    })
    expect(mockInvoke).toHaveBeenNthCalledWith(2, "connectors_keyring_set", {
      adapterId: "lark-8",
      credential: "appSecret",
      value: "v",
    })
    expect(mockInvoke).toHaveBeenNthCalledWith(3, "connectors_keyring_delete", {
      adapterId: "lark-8",
      credential: "appSecret",
    })
    expect(mockInvoke).toHaveBeenNthCalledWith(4, "connectors_keyring_list", {
      adapterId: "lark-8",
      accounts: ["appId", "appSecret"],
    })
  })

  // The OS keyring cannot enumerate; a probe with no candidates always answers
  // "none", which is indistinguishable from "nothing is stored". This used to
  // be the only behaviour available.
  it("secrets.list probes nothing when the adapter declares no credentials", async () => {
    mockInvoke.mockResolvedValueOnce([])
    const ctx = buildAdapterContext({
      adapterId: "lark-9",
      signal: new AbortController().signal,
      bus: makeBus(),
    })
    expect(await ctx.secrets.list()).toEqual([])
    expect(mockInvoke).toHaveBeenCalledWith("connectors_keyring_list", {
      adapterId: "lark-9",
      accounts: [],
    })
  })

  it("logger routes adapter messages through the unified structured logger under connectors:<id>", () => {
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-9",
      signal: new AbortController().signal,
      bus,
    })
    const debug = jest.spyOn(console, "debug").mockImplementation(() => {})
    const info = jest.spyOn(console, "info").mockImplementation(() => {})
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const error = jest.spyOn(console, "error").mockImplementation(() => {})
    ctx.logger.debug("d", { a: 1 })
    ctx.logger.info("i")
    ctx.logger.warn("w", { x: "y" })
    ctx.logger.error("e")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain("[connectors:lark-9]")
    expect(warn.mock.calls[0].at(-1)).toMatchObject({ x: "y" })
    expect(error).toHaveBeenCalledTimes(1)
    expect(String(error.mock.calls[0][0])).toContain("[connectors:lark-9]")
    debug.mockRestore()
    info.mockRestore()
    warn.mockRestore()
    error.mockRestore()
  })

  // No adapter registers a per-adapter HTTP route in v1, and the underlying
  // `connectors_bind_webhook_route` Rust command does not exist. These now
  // throw a clear, self-documenting error (via `notImplemented`) rather than
  // firing a phantom `invoke` that would surface an opaque "command not found".
  it("bindWebhookRoute throws a self-documenting error and never invokes a phantom command", () => {
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-a",
      signal: new AbortController().signal,
      bus,
    })
    expect(() => ctx.tauri.bindWebhookRoute("lark-a", "/lark-webhook")).toThrow(
      /bindWebhookRoute is not wired/
    )
    expect(mockInvoke).not.toHaveBeenCalledWith("connectors_bind_webhook_route", expect.anything())
  })

  it("unbindWebhookRoute throws a self-documenting error and never invokes a phantom command", () => {
    const bus = makeBus()
    const ctx = buildAdapterContext({
      adapterId: "lark-b",
      signal: new AbortController().signal,
      bus,
    })
    expect(() => ctx.tauri.unbindWebhookRoute("lark-b", "/lark-webhook")).toThrow(
      /unbindWebhookRoute is not wired/
    )
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "connectors_unbind_webhook_route",
      expect.anything()
    )
  })
})
