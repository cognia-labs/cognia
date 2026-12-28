import * as personalSinkHost from "@/lib/execution/personal-sink"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
jest.mock("@/lib/audio/transcode", () => ({
  ...jest.requireActual("@/lib/audio/transcode"),
  transcodeAudio: jest.fn(),
}))
// Production next-intl exports createTranslator. The global Jest replacement
// omits it; this adapter suite needs the runtime translator for replay titles.
jest.mock("@/lib/i18n/runtime-translator", () => ({
  ...jest.requireActual("@/lib/i18n/runtime-translator"),
  getRuntimeTranslator: async () => (key: string, values: { skillId: string }) => {
    const messages = jest.requireActual("@/i18n/messages/en/skills.json").actingIdentity
    return messages[key].replace("{skillId}", values.skillId)
  },
}))
import { invoke } from "@tauri-apps/api/core"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import Dexie from "dexie"
import { listen } from "@tauri-apps/api/event"
import type { AdapterContext } from "@cognia/plugin-contract/types/connectors/adapter"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import { createQQOfficialAdapter, QQRecallError } from "./index"
import { __resetQQMsgSeqForTesting, qqPassiveMsgSeq, qqPassiveReplyCount } from "./serialize"
import { startQQGateway } from "./gateway-client"
import { gateInboundEvent } from "@/lib/connectors/at-gate"
import { findQQReference, recordQQReference } from "./references"
import { wasDeliveredByUs } from "@/lib/connectors/delivered-messages"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { ensureConnectorInboundJob } from "@/lib/db/connector-inbound-jobs"
import { getBus, __resetBusForTesting } from "@/lib/connectors/bus"
import { getDb } from "@/lib/db/schema"
import { recordCallbackBinding } from "../_shared/a2ui-mapper"
import { parseQQDispatch } from "./parse"
import {
  inboundEventFromStoredMessage,
  inboundEventToStoredParts,
} from "@/lib/db/inbound-stored-parts"
import { inboundReplyLookupIds, resolveInboundReplyTo } from "@/lib/connectors/inbound-reply-to"
import { evaluatePolicy } from "@/lib/connectors/policy-eval"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { captureSystemDeliveryContext } from "@/lib/connectors/event-context"
import { rememberConnectorAssets } from "@/lib/connectors/assets"
import { resolveQQInteraction } from "./interactions"
import { buildHelpSurface } from "@/lib/connectors/help/build-help-surface"
import { buildA2UISegment } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"

const quoteDbFixture = createDbTestFixture()
beforeAll(quoteDbFixture.initialize)
beforeEach(quoteDbFixture.restore)
afterAll(quoteDbFixture.dispose)

jest.mock("./gateway-client", () => ({
  ...jest.requireActual("./gateway-client"),
  startQQGateway: jest.fn(),
}))

// The at-gate reads adapter rows from Dexie; the adapter tests only care that
// the dispatch pipeline runs, so let every event through.
jest.mock("@/lib/connectors/at-gate", () => ({
  ...jest.requireActual("@/lib/connectors/at-gate"),
  gateInboundEvent: jest.fn(async () => true),
}))

const mockInvoke = invoke as jest.Mock
const mockStartGateway = startQQGateway as jest.Mock

function httpResp(status: number, body: unknown, headers: Record<string, string> = {}) {
  return { status, headers, body: typeof body === "string" ? body : JSON.stringify(body) }
}

function adapter(extra: Partial<Parameters<typeof createQQOfficialAdapter>[0]> = {}) {
  return createQQOfficialAdapter({
    id: "qq-1",
    displayName: "QQ Bot",
    accessToken: async () => "tok",
    ...extra,
  })
}

/** All `connectors_http_request` invocations as `{ method, url, body }`. */
function httpCalls(): Array<{ method: string; url: string; body?: string }> {
  return mockInvoke.mock.calls
    .filter(([cmd]: [string]) => cmd === "connectors_http_request")
    .map((c) => (c[1] as { req: { method: string; url: string; body?: string } }).req)
}

/**
 * Start the adapter on a fake gateway that yields ONE dispatch and then hangs,
 * so `handleDispatch` populates the per-conversation last-inbound cache.
 */
async function startWithDispatch(a: ReturnType<typeof adapter>, dispatch: unknown) {
  let delivered = false
  mockStartGateway.mockReturnValue({
    selfId: "bot",
    dispatches: fakeDispatches(() => {
      if (!delivered) {
        delivered = true
        return Promise.resolve({ done: false, value: dispatch })
      }
      return new Promise(() => {})
    }),
  })
  await a.start(fakeCtx())
  await new Promise((r) => setTimeout(r, 0))
}

const C2C_DISPATCH = {
  op: 0,
  t: "C2C_MESSAGE_CREATE",
  d: { id: "in-1", content: "hi", author: { user_openid: "UO" } },
}

function sendReq(extra: Partial<OutboundRequest> = {}): OutboundRequest {
  return {
    conversationRef: {
      platform: "qq-official",
      adapterId: "qq-1",
      scene: "group",
      sceneId: "GO",
      msgId: "m1",
    },
    segments: [{ type: "text", text: "hello" }],
    metadata: { idempotencyKey: "k" },
    ...extra,
  }
}

function fakeCtx(): AdapterContext {
  return { emit: jest.fn() } as unknown as AdapterContext
}

/** Hand-rolled async iterable so tests control exactly how the stream ends. */
function fakeDispatches(next: () => Promise<IteratorResult<unknown>>) {
  const it = {
    [Symbol.asyncIterator]: () => it,
    next,
  }
  return it
}

beforeEach(() => {
  mockInvoke.mockReset()
  mockStartGateway.mockReset()
  jest.mocked(gateInboundEvent).mockReset().mockResolvedValue(true)
  __resetQQMsgSeqForTesting()
  __resetBusForTesting()
})

it.each(["group", "c2c"] as const)(
  "delivers %s image-text cards through normal adapter receipts",
  async (scene) => {
    mockInvoke.mockResolvedValue(
      httpResp(200, { id: "card-message", ext_info: { ref_idx: "REFIDX_card" } })
    )
    const result = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "inbound",
        },
        segments: [
          {
            type: "card",
            card: {
              kind: "image-text",
              payload: {
                title: "Article",
                description: "Summary",
                url: "https://example.org/article",
                imageUrl: "https://example.org/cover.png",
              },
            },
          },
        ],
      })
    )
    expect(result).toMatchObject({ ok: true, platformMessageId: `${scene}:target:card-message` })
    expect(httpCalls()).toHaveLength(1)
    expect(JSON.parse(httpCalls()[0].body!)).toMatchObject({
      msg_type: 8,
      card: { type: "tuwen", content: { pic_url: "https://example.org/cover.png" } },
    })
    expect(
      await wasDeliveredByUs("qq-1", "qq-official:qq-1:target", `${scene}:target:card-message`)
    ).toBe(true)
    expect(
      await findQQReference(
        { adapterId: "qq-1", scene, sceneId: "target" },
        { messageId: "card-message" }
      )
    ).toMatchObject({ referenceIndex: "REFIDX_card" })
  }
)

it("preflights an invalid trailing card before posting an earlier valid part", async () => {
  const result = await adapter().send(
    sendReq({
      segments: [
        { type: "markdown", md: "Before" },
        {
          type: "card",
          card: {
            kind: "image-text",
            payload: {
              title: "Title",
              description: "Summary",
              url: "https://example.org",
              imageUrl: "file:///private/secret.png",
            },
          },
        },
      ],
    })
  )
  expect(result).toMatchObject({ ok: false, error: { code: "validation", retryable: false } })
  expect(httpCalls()).toHaveLength(0)
  expect(qqPassiveReplyCount("m1")).toBe(0)
})

describe("createQQOfficialAdapter", () => {
  it.each(
    (["group", "c2c"] as const).flatMap((scene) =>
      (["Table", "Chart"] as const).flatMap((component) =>
        (scene === "c2c"
          ? (["reply", "proactive", "reengagement"] as const)
          : (["reply", "proactive"] as const)
        ).map((mode) => ({ scene, component, mode }))
      )
    )
  )(
    "blocks newly rendered numeric PII in $scene $component $mode before HTTP",
    async ({ scene, component, mode }) => {
      const input: OutboundRequest = {
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "input",
        },
        segments: [
          buildA2UISegment("numeric", {
            rootId: "data",
            dataModel: { rows: [{ name: "A", amount: 4111111111111111 }] },
            components: {
              data: {
                component,
                columns: [{ key: "amount", header: "Amount" }],
                chartType: "bar",
                xKey: "name",
                yKeys: ["amount"],
                data: { path: "/rows" },
              },
            },
          }),
        ],
        metadata: { idempotencyKey: "numeric-pii" },
        sendOptions: { mode },
      }
      expect(hasNoLeakingPiiDeep(input.segments)).toBe(true)
      const result = await adapter().send(input)
      expect(result).toMatchObject({
        ok: false,
        error: { code: "validation", retryable: false, message: expect.stringMatching(/PII gate/) },
      })
      expect(httpCalls()).toHaveLength(0)
      expect(qqPassiveReplyCount("input")).toBe(0)
      expect(await getDb().connectorCallbackBindings.count()).toBe(0)
    }
  )

  it.each(["group", "c2c"] as const)(
    "sends selected %s table data through the real automatic fallback path",
    async (scene) => {
      mockInvoke.mockResolvedValue(httpResp(200, { id: "table-sent" }))
      const result = await adapter().send({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "input",
        },
        segments: [
          buildA2UISegment("table", {
            rootId: "table",
            dataModel: { rows: [{ units: 123, hidden: "not-displayed" }] },
            components: {
              table: {
                component: "Table",
                columns: [{ key: "units", header: "Units" }],
                data: { path: "/rows" },
              },
            },
          }),
        ],
        metadata: { idempotencyKey: "table-data" },
      })
      expect(result).toMatchObject({
        ok: true,
        downgrades: [{ from: "a2ui", to: "text", reason: "qq_a2ui_text_alternative" }],
      })
      expect(httpCalls()).toHaveLength(1)
      expect(JSON.parse(httpCalls()[0].body!)).toMatchObject({
        msg_type: 0,
        content: "[Table]\n1. Units: 123",
      })
      expect(httpCalls()[0].body).not.toContain("not-displayed")
      expect(await getDb().connectorCallbackBindings.count()).toBe(0)
    }
  )

  it.each(["channel", "direct"] as const)(
    "uses trusted per-instance Markdown configuration for %s",
    async (scene) => {
      mockInvoke.mockResolvedValue(httpResp(200, { id: "sent" }))
      const input: OutboundRequest = {
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "guild",
          msgId: "input",
          guildMarkdownEnabled: true,
        },
        segments: [{ type: "markdown", md: "## Native" }],
        metadata: { idempotencyKey: "guild-markdown" },
      }
      expect(await adapter({ guildMarkdownEnabled: true }).send(input)).toMatchObject({
        ok: true,
        platformMessageId: `${scene}:guild:sent`,
      })
      expect(JSON.parse(httpCalls()[0].body!)).toEqual({
        markdown: { content: "## Native" },
        msg_id: "input",
      })
      expect(await adapter().send(input)).toMatchObject({
        ok: true,
        downgrades: [{ from: "markdown", to: "text", reason: "qq_markdown_scene_unsupported" }],
      })
      expect(JSON.parse(httpCalls()[1].body!)).toEqual({ content: "## Native", msg_id: "input" })
    }
  )

  it.each(["channel", "direct"] as const)(
    "never retries %s native Markdown as text after rejection or uncertain audit",
    async (scene) => {
      const input: OutboundRequest = {
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "guild",
          msgId: "input",
        },
        segments: [{ type: "markdown", md: "**Native**" }],
        metadata: { idempotencyKey: "guild-reject" },
      }
      const a = adapter({ guildMarkdownEnabled: true })
      mockInvoke.mockResolvedValueOnce(
        httpResp(400, { code: 304003, message: "permission denied" })
      )
      expect(await a.send(input)).toMatchObject({ ok: false })
      expect(httpCalls()).toHaveLength(1)
      mockInvoke.mockResolvedValueOnce(
        httpResp(202, { code: 304024, data: { message_audit: { audit_id: "guild-audit" } } })
      )
      expect(await a.send(input)).toMatchObject(
        scene === "channel"
          ? {
              ok: false,
              pendingReceipt: { id: "guild-audit" },
              error: { code: "delivery_pending", retryable: false },
            }
          : { ok: false, error: { code: "reconciliation_required", retryable: false } }
      )
      expect(httpCalls()).toHaveLength(2)
      for (const call of httpCalls()) expect(JSON.parse(call.body!)).toHaveProperty("markdown")
    }
  )

  it.each(["channel", "direct"] as const)(
    "retains confirmed %s Markdown parts when a later part is uncertain",
    async (scene) => {
      mockInvoke
        .mockResolvedValueOnce(httpResp(200, { id: "confirmed-markdown" }))
        .mockResolvedValueOnce(
          httpResp(202, { code: 304024, data: { message_audit: { audit_id: "partial-audit" } } })
        )
      const result = await adapter({ guildMarkdownEnabled: true }).send({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "guild",
          msgId: "input",
        },
        segments: [
          { type: "markdown", md: "## First" },
          { type: "image", url: "https://example.org/p.png" },
        ],
        metadata: { idempotencyKey: "guild-partial" },
      })
      expect(result).toMatchObject({
        ok: false,
        platformMessageId: `${scene}:guild:confirmed-markdown`,
        error: { code: "reconciliation_required", retryable: false },
      })
      expect(result).not.toHaveProperty("pendingReceipt")
      expect(httpCalls().map((call) => JSON.parse(call.body!))).toEqual([
        { markdown: { content: "## First" }, msg_id: "input" },
        { content: "", image: "https://example.org/p.png", msg_id: "input" },
      ])
      expect(
        await wasDeliveredByUs(
          "qq-1",
          "qq-official:qq-1:guild",
          `${scene}:guild:confirmed-markdown`
        )
      ).toBe(true)
    }
  )

  it("reports gateway starting until authenticated and stops reporting running on disconnect", async () => {
    mockStartGateway.mockReturnValue({
      selfId: "",
      dispatches: fakeDispatches(() => new Promise(() => {})),
    })
    const a = adapter()
    await a.start(fakeCtx())
    try {
      expect(a.health().state).toBe("starting")
      const options = mockStartGateway.mock.calls[0][0]
      options.onHealth?.({ state: "running" })
      expect(a.health().state).toBe("running")
      options.onHealth?.({ state: "degraded", reason: "QQ gateway closed (code 4009)" })
      expect(a.health()).toMatchObject({
        state: "degraded",
        reason: "QQ gateway closed (code 4009)",
      })
      await a.stop()
      options.onHealth?.({ state: "running" })
      expect(a.health().state).toBe("down")
    } finally {
      await a.stop()
    }
  })

  describe("native C2C recall delivery", () => {
    it.each(["receipt", "checkpoint"])(
      "does not resend after a successful frame whose %s ACK cannot be stored",
      async (fault) => {
        const a = adapter(),
          request = recall()
        await startWithDispatch(a, C2C_DISPATCH)
        mockInvoke.mockResolvedValue(httpResp(200, { id: "known-recall" }))
        const table = getDb().inboundLedger,
          original = table.put.bind(table)
        let failed = false
        const spy = jest.spyOn(table, "put").mockImplementation((...args) => {
          const row = args[0]
          if (
            !failed &&
            (fault === "receipt"
              ? row.deliveryReceipt?.phase === "sent"
              : row.qqStream?.phase === "closed")
          ) {
            failed = true
            return Dexie.Promise.reject(new Error("ACK write unavailable"))
          }
          return original(...args)
        })
        try {
          expect(await a.send(request)).toMatchObject({
            ok: false,
            error: { code: "reconciliation_required" },
          })
        } finally {
          spy.mockRestore()
          await a.stop()
        }
        expect(failed).toBe(true)
        expect(await adapter().send(request)).toMatchObject({
          ok: false,
          error: { code: "reconciliation_required" },
        })
        expect(httpCalls()).toHaveLength(1)
      }
    )
    it.each(["cancelled", "uncertain"])(
      "retains %s recall checkpoints during cleanup and refuses replay",
      async (phase) => {
        const a = adapter(),
          request = recall()
        await startWithDispatch(a, C2C_DISPATCH)
        mockInvoke.mockResolvedValue(httpResp(200, { id: "recall" }))
        const partial = {
          conversationRef: request.conversationRef,
          streamKey: request.metadata.streamKey,
          sendOptions: request.sendOptions,
          text: "Hello",
        }
        if (phase === "uncertain") mockInvoke.mockRejectedValueOnce(new Error("ACK lost"))
        if (phase === "uncertain") await expect(a.streamReply!(partial)).rejects.toThrow()
        else {
          await a.streamReply!(partial)
          await a.cancelStreamReply!({ ...partial, streamKey: request.metadata.streamKey! })
        }
        await a.stop()
        const row = (await getDb().inboundLedger.where("namespace").equals("qq-stream").first())!
        await getDb().inboundLedger.update(row.id, { receivedAt: Date.now() - 2 * 86400_000 })
        const restored = adapter()
        await startWithDispatch(restored, C2C_DISPATCH)
        await restored.send({
          ...request,
          conversationRef: { ...request.conversationRef, sceneId: "other-user" },
          metadata: { idempotencyKey: "other", streamKey: "other" },
        })
        const count = httpCalls().length
        expect(await restored.send(request)).toMatchObject({
          ok: false,
          error: { code: phase === "uncertain" ? "reconciliation_required" : "validation" },
        })
        expect(httpCalls()).toHaveLength(count)
        expect((await getDb().inboundLedger.get(row.id))?.qqStream?.phase).toBe(phase)
        await restored.stop()
      }
    )
    it("isolates the same capture key across recipients", async () => {
      const a = adapter(),
        request = recall()
      await startWithDispatch(a, C2C_DISPATCH)
      mockInvoke.mockResolvedValue(httpResp(200, { id: "recall" }))
      expect((await a.send(request)).ok).toBe(true)
      expect(
        (
          await a.send({
            ...request,
            conversationRef: { ...request.conversationRef, sceneId: "other-user" },
            metadata: { ...request.metadata, idempotencyKey: "other" },
          })
        ).ok
      ).toBe(true)
      expect(httpCalls()).toHaveLength(2)
      expect(
        await getDb().inboundLedger.where("namespace").equals("connector-delivery").count()
      ).toBe(2)
      await a.stop()
    })
    it.each([
      [400, 40054005],
      [200, 40054005],
      [400, 304024],
      [200, 304024],
      [401, 304024],
      [202, 0],
    ])(
      "keeps HTTP%s business %s ambiguous and preserves the recall allowance",
      async (status, code) => {
        const a = adapter()
        await startWithDispatch(a, C2C_DISPATCH)
        mockInvoke.mockResolvedValue(
          httpResp(status, { err_code: code, data: { message_audit: { audit_id: "pending" } } })
        )
        const request = recall()
        expect(await a.send(request)).toMatchObject({
          ok: false,
          error: { code: "reconciliation_required" },
        })
        expect(
          await a.send({ ...request, metadata: { idempotencyKey: "second", streamKey: "second" } })
        ).toMatchObject({ ok: false, error: { code: "validation" } })
        expect(httpCalls()).toHaveLength(1)
        await a.stop()
      }
    )
    it("refuses a first frame whose recall and minute windows expired during token acquisition", async () => {
      let clock = Date.UTC(2026, 9, 28, 12, 0, 59, 500)
      const time = jest.spyOn(Date, "now").mockImplementation(() => clock)
      let delay = true
      const a = adapter({
        accessToken: async () => {
          if (delay) {
            clock += 1000
            delay = false
          }
          return "tok"
        },
      })
      try {
        await startWithDispatch(a, C2C_DISPATCH)
        const request = recall()
        request.conversationRef.receivedAt = clock - 86400_000 + 500
        mockInvoke.mockResolvedValue(httpResp(200, { id: "recall" }))
        expect(await a.send(request)).toMatchObject({ ok: false, error: { code: "validation" } })
        expect(httpCalls()).toHaveLength(0)
      } finally {
        time.mockRestore()
        await a.stop()
      }
    })
    function recall() {
      return sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "c2c",
          sceneId: "recall-user",
          msgId: "source",
          receivedAt: Date.now() - 2 * 86400_000,
        },
        segments: [{ type: "markdown", md: "Hello world" }],
        sendOptions: { mode: "reengagement" },
        metadata: { idempotencyKey: "recall-final", streamKey: "recall-turn" },
      })
    }
    it("hands a growing recall to the governed queue and finalizes one native message with one quota", async () => {
      const a = adapter(),
        request = recall()
      await startWithDispatch(a, C2C_DISPATCH)
      mockInvoke.mockResolvedValue(httpResp(200, { id: "native-recall" }))
      await a.streamReply!({
        conversationRef: request.conversationRef,
        streamKey: request.metadata.streamKey,
        sendOptions: request.sendOptions,
        text: "Hello",
      })
      await a.streamReply!({
        conversationRef: request.conversationRef,
        streamKey: request.metadata.streamKey,
        sendOptions: request.sendOptions,
        text: "Hello w",
      })
      const { getConnectorDeliveryGateway } = await import("@/lib/connectors/delivery-gateway")
      const { startOutboundRunner } = await import("@/lib/connectors/outbound-runner")
      const row = await getConnectorDeliveryGateway().enqueue({
        personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
        adapterId: a.id,
        conversationKey: "qq-official:qq-1:recall-user",
        request,
        source: "manual",
      })
      const controller = new AbortController()
      const running = startOutboundRunner({
        adapters: new Map([[a.id, a]]),
        signal: controller.signal,
        pollIntervalMs: 10,
      })
      try {
        for (
          let i = 0;
          i < 500 && (await getDb().outboundQueue.get(row.id))?.status !== "sent";
          i++
        )
          await new Promise((r) => setTimeout(r, 3))
        expect(await getDb().outboundQueue.get(row.id)).toMatchObject({
          status: "sent",
          platformMessageId: "c2c:recall-user:native-recall",
        })
        const calls = httpCalls()
        expect(calls).toHaveLength(3)
        expect(calls.every((c) => c.url.endsWith("/stream_messages"))).toBe(true)
        expect(calls.map((c) => JSON.parse(c.body!))).toMatchObject([
          { index: 0, input_state: 1, is_wakeup: true },
          { index: 1, input_state: 1, is_wakeup: true },
          { index: 2, input_state: 10, is_wakeup: true, stream_msg_id: "native-recall" },
        ])
        const receipts = await getDb()
          .inboundLedger.where("namespace")
          .equals("connector-delivery")
          .toArray()
        expect(receipts).toHaveLength(1)
        expect(
          receipts[0].deliveryReceipt!.quotas.filter((q) => q.key.startsWith("reengagement:"))
        ).toMatchObject([{ cost: 1 }])
        expect(qqPassiveReplyCount("source")).toBe(0)
        expect(
          await a.send({
            ...request,
            metadata: { idempotencyKey: "another", streamKey: "another" },
          })
        ).toMatchObject({ ok: false, error: { code: "validation" } })
        expect(httpCalls()).toHaveLength(3)
      } finally {
        controller.abort()
        await running
        await a.stop()
      }
    })
    it("retains completed and cancelled recall evidence beyond the ordinary 24-hour checkpoint lifetime", async () => {
      const request = recall(),
        a = adapter()
      await startWithDispatch(a, C2C_DISPATCH)
      mockInvoke.mockResolvedValue(httpResp(200, { id: "recall" }))
      expect((await a.send(request)).ok).toBe(true)
      await a.stop()
      const past = Date.now() - 2 * 86400_000
      const rows = await getDb().inboundLedger.where("namespace").equals("qq-stream").toArray()
      await getDb().inboundLedger.update(rows[0].id, { receivedAt: past })
      const restored = adapter()
      await startWithDispatch(restored, C2C_DISPATCH)
      // Another conversation triggers checkpoint pruning without sharing this recipient's allowance.
      expect(
        (
          await restored.send({
            ...request,
            conversationRef: { ...request.conversationRef, sceneId: "another-user" },
            metadata: { idempotencyKey: "other", streamKey: "other" },
          })
        ).ok
      ).toBe(true)
      const count = httpCalls().length
      expect((await restored.send(request)).ok).toBe(true)
      expect(httpCalls()).toHaveLength(count)
      expect(await getDb().inboundLedger.get(rows[0].id)).toBeDefined()
      await restored.stop()
    })
    it.each(["ambiguous", "opt-out", "pii"])(
      "blocks unsafe recall %s before another provider send",
      async (kind) => {
        const a = adapter(),
          request = recall()
        await startWithDispatch(a, C2C_DISPATCH)
        mockInvoke.mockImplementation(async () => {
          if (kind === "ambiguous") throw new Error("ack lost")
          return httpResp(200, { id: "recall" })
        })
        if (kind === "opt-out") {
          const { refreshConnectorConversationDeliveryTarget } =
            await import("@/lib/db/connector-conversation-state")
          const target = {
            address: {
              conversationKey: "qq-official:qq-1:recall-user",
              platform: "qq-official" as const,
              adapterId: "qq-1",
              scopeKind: "private" as const,
              containerId: "recall-user",
            },
            conversationRef: request.conversationRef,
            refreshedAt: Date.now(),
          }
          await refreshConnectorConversationDeliveryTarget(target)
          await getDb().connectorConversationStates.update(target.address.conversationKey, {
            deliveryPermissions: { proactive: false, updatedAt: Date.now() },
          })
        }
        const partial = {
          conversationRef: request.conversationRef,
          streamKey: request.metadata.streamKey,
          sendOptions: request.sendOptions,
          text: kind === "pii" ? "Contact private@example.com" : "Hello",
        }
        await expect(a.streamReply!(partial)).rejects.toThrow()
        if (kind === "ambiguous") {
          expect(await adapter().send(request)).toMatchObject({
            ok: false,
            error: { code: "reconciliation_required" },
          })
          expect(httpCalls()).toHaveLength(1)
        } else expect(httpCalls()).toHaveLength(0)
        await a.stop()
      }
    )
  })
  it("does not acknowledge a menu as accepted when production context capture fails", async () => {
    const { buildAdapterContext } = await import("@/lib/connectors/adapter-context")
    const bus = getBus(),
      observed = jest.fn(),
      controller = new AbortController()
    bus.subscribeInbound(observed)
    const a = adapter({ transportMode: "webhook" })
    const ctx = buildAdapterContext({ adapterId: "qq-1", signal: controller.signal, bus })
    await a.start(ctx)
    const spy = jest
      .spyOn(getDb().connectorAudit, "add")
      .mockRejectedValueOnce(new Error("capture unavailable"))
    try {
      mockInvoke.mockResolvedValue(httpResp(204, ""))
      const listener = (listen as jest.Mock).mock.calls
        .filter(([name]) => name === "connectors://webhook/qq-1")
        .at(-1)![1]
      listener({
        payload: {
          op: 0,
          t: "INTERACTION_CREATE",
          d: {
            id: "menu-failure",
            type: 12,
            scene: "c2c",
            user_openid: "user",
            timestamp: new Date().toISOString(),
            data: { resolved: { feature_id: "help" } },
          },
        },
      })
      for (let i = 0; i < 200 && !httpCalls().length; i++)
        await new Promise((r) => setTimeout(r, 2))
      expect(httpCalls()).toHaveLength(1)
      expect(JSON.parse(httpCalls()[0].body!)).toEqual({ code: 1 })
      expect(observed).not.toHaveBeenCalled()
      expect(await getDb().inboundLedger.where("namespace").equals("inbound").count()).toBe(0)
    } finally {
      spy.mockRestore()
      await a.stop()
    }
  })
  it("retains known audit correlation when the host's first persistence attempt fails", async () => {
    const a = adapter()
    mockInvoke.mockResolvedValue(
      httpResp(202, { err_code: 304024, data: { message_audit: { audit_id: "audit" } } })
    )
    const persist = jest.fn(async () => {
      throw new Error("disk temporarily unavailable")
    })
    const result = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "channel",
          sceneId: "channel",
          msgId: "in",
          receivedAt: Date.now(),
        },
      }),
      { onPendingReceipt: persist }
    )
    expect(result).toMatchObject({
      ok: false,
      pendingReceipt: { id: "audit" },
      error: { retryable: false },
    })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(httpCalls()).toHaveLength(1)
  })
  it.each([false, true])(
    "subscribes to channel audit events only when explicitly enabled: %s",
    async (enabled) => {
      const a = adapter({ receiveMessageAudit: enabled })
      await startWithDispatch(a, C2C_DISPATCH)
      expect(Boolean(mockStartGateway.mock.calls.at(-1)![0].intents & (1 << 27))).toBe(enabled)
      await a.stop()
    }
  )
  it.each(
    (["webhook", "gateway"] as const).flatMap((transport) =>
      [12, 13, 14, 15, 16, 18, 19, 20].map((type) => ({ transport, type }))
    )
  )(
    "routes $transport native type$type through the common event bus, with ACK only for menus",
    async ({ transport, type }) => {
      const observed = jest.fn(),
        bus = getBus()
      bus.subscribeInbound(observed)
      const a = adapter({ transportMode: transport })
      mockInvoke.mockResolvedValue(httpResp(204, ""))
      const resolved =
        type === 12
          ? { feature_id: "help" }
          : type === 13
            ? { message_id: "sent", feedback_opt: "UNLIKE", checked: 0 }
            : type === 15
              ? { action: "QUIT_STORY" }
              : type === 18 || type === 19
                ? { authorize_data: { scope: type === 19 ? "group_push" : "c2c_push" } }
                : {}
      const dispatch = {
        op: 0,
        t: "INTERACTION_CREATE",
        d: {
          id: `control-${type}`,
          type,
          scene: type === 19 ? "group" : "c2c",
          user_openid: "user",
          group_openid: "group",
          group_member_openid: "operator",
          timestamp: new Date().toISOString(),
          data: { resolved },
        },
      }
      let delivered = false
      mockStartGateway.mockReturnValue({
        selfId: "bot",
        dispatches: fakeDispatches(() => {
          if (!delivered) {
            delivered = true
            return Promise.resolve({ done: false, value: dispatch })
          }
          return new Promise(() => {})
        }),
      })
      await a.start({
        emit: (event, options) => bus.dispatchInboundFull(event, options),
      } as AdapterContext)
      try {
        if (transport === "webhook") {
          const listener = (listen as jest.Mock).mock.calls
            .filter(([name]) => name === "connectors://webhook/qq-1")
            .at(-1)![1]
          listener({ payload: dispatch })
        }
        for (let i = 0; i < 200 && !observed.mock.calls.length; i++)
          await new Promise((r) => setTimeout(r, 2))
        expect(observed).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "system",
            systemKind: type === 13 ? "reaction_removed" : "interaction",
            interaction: expect.any(Object),
            conversationKey: `qq-official:qq-1:${type === 19 ? "group" : "user"}`,
            conversationRef: expect.objectContaining({ scene: type === 19 ? "group" : "c2c" }),
            sender: expect.objectContaining({ remoteUserId: type === 19 ? "operator" : "user" }),
            ...(type === 13
              ? { replacesMessageId: "c2c:user:sent", segments: [{ type: "emoji", code: "👎" }] }
              : {}),
          })
        )
        for (let i = 0; i < 100 && type === 12 && !httpCalls().length; i++)
          await new Promise((r) => setTimeout(r, 2))
        expect(httpCalls().map((call) => call.url)).toEqual(
          type === 12 ? ["https://api.bot.qq.com/interactions/control-12"] : []
        )
        if (type === 12) expect(JSON.parse(httpCalls()[0].body!)).toEqual({ code: 0 })
        expect(await getDb().messages.count()).toBe(0)
        expect(await getDb().outboundQueue.count()).toBe(0)
      } finally {
        await a.stop()
      }
    }
  )
  it.each([0, 1])(
    "does not settle a multipart channel job from part %s audit evidence or resend it",
    async (pendingPart) => {
      const { enqueueOutbound, listDueNow } = await import("@/lib/db/outbound-jobs")
      const { startOutboundRunner } = await import("@/lib/connectors/outbound-runner")
      const a = adapter({ transportMode: "webhook" })
      await a.start({ emit: (event) => getBus().dispatchInboundFull(event) } as AdapterContext)
      const send = jest.spyOn(a, "send")
      if (pendingPart === 1) mockInvoke.mockResolvedValueOnce(httpResp(200, { id: "first-part" }))
      mockInvoke.mockResolvedValueOnce(
        httpResp(202, {
          err_code: 304024,
          data: { message_audit: { audit_id: "one-part-only" } },
        })
      )
      const row = await enqueueOutbound({
        adapterId: "qq-1",
        conversationKey: "qq-official:qq-1:channel",
        source: "manual",
        request: sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene: "channel",
            sceneId: "channel",
            msgId: "in",
          },
          segments: [
            { type: "image", url: "https://cdn.example.org/first.png" },
            { type: "image", url: "https://cdn.example.org/second.png" },
          ],
        }),
      })
      const controller = new AbortController()
      const running = startOutboundRunner({
        adapters: new Map([[a.id, a]]),
        signal: controller.signal,
        pollIntervalMs: 10,
      })
      try {
        for (
          let i = 0;
          i < 500 && (await getDb().outboundQueue.get(row.id))?.status !== "delivery_unknown";
          i++
        )
          await new Promise((r) => setTimeout(r, 2))
        expect(await send.mock.results[0].value).toMatchObject({
          ok: false,
          error: { code: "reconciliation_required", retryable: false },
        })
        expect(await send.mock.results[0].value).not.toHaveProperty("pendingReceipt")
        expect((await getDb().outboundQueue.get(row.id))?.pendingReceipt).toBeUndefined()
        const listener = (listen as jest.Mock).mock.calls
          .filter(([name]) => name === "connectors://webhook/qq-1")
          .at(-1)![1]
        listener({
          payload: {
            op: 0,
            t: "MESSAGE_AUDIT_PASS",
            id: "part-audit",
            d: {
              audit_id: "one-part-only",
              guild_id: "guild",
              channel_id: "channel",
              message_id: "one-part",
              audit_time: new Date().toISOString(),
            },
          },
        })
        for (
          let i = 0;
          i < 200 &&
          !(await getDb().inboundLedger.where("namespace").equals("connector-status").count());
          i++
        )
          await new Promise((r) => setTimeout(r, 2))
        expect(
          await getDb().inboundLedger.where("namespace").equals("connector-status").count()
        ).toBe(1)
        expect((await getDb().outboundQueue.get(row.id))?.status).toBe("delivery_unknown")
        expect(await listDueNow()).toEqual([])
        expect(
          await wasDeliveredByUs("qq-1", row.conversationKey, "channel:channel:one-part")
        ).toBe(false)
        await new Promise((r) => setTimeout(r, 30))
        expect(send).toHaveBeenCalledTimes(1)
        expect(httpCalls()).toHaveLength(pendingPart + 1)
      } finally {
        controller.abort()
        await running
        await a.stop()
      }
    }
  )
  it.each(["early", "late", "restart"] as const)(
    "reconciles an %s channel audit through the shared durable queue without another POST",
    async (timing) => {
      const { enqueueOutbound } = await import("@/lib/db/outbound-jobs")
      const { startOutboundRunner } = await import("@/lib/connectors/outbound-runner")
      const ctx = {
        emit: (event: NormalizedInboundEvent) => getBus().dispatchInboundFull(event),
      } as AdapterContext
      let a = adapter({ transportMode: "webhook" })
      await a.start(ctx)
      const row = await enqueueOutbound({
        adapterId: "qq-1",
        conversationKey: "qq-official:qq-1:channel",
        source: "manual",
        request: sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene: "channel",
            sceneId: "channel",
            msgId: "in",
            receivedAt: Date.now(),
          },
        }),
      })
      const audit = {
        op: 0,
        t: "MESSAGE_AUDIT_PASS",
        id: "audit-pass",
        d: {
          audit_id: "audit",
          guild_id: "guild",
          channel_id: "channel",
          audit_time: new Date().toISOString(),
          message_id: "delivered",
        },
      }
      const deliver = () =>
        (listen as jest.Mock).mock.calls
          .filter(([name]) => name === "connectors://webhook/qq-1")
          .at(-1)![1]({ payload: audit })
      mockInvoke.mockImplementation(async (command) => {
        if (command === "connectors_http_request") {
          if (timing === "early") {
            deliver()
            for (
              let i = 0;
              i < 200 &&
              !(await getDb().inboundLedger.where("namespace").equals("connector-status").count());
              i++
            )
              await new Promise((r) => setTimeout(r, 2))
          }
          return httpResp(202, { err_code: 304024, data: { message_audit: { audit_id: "audit" } } })
        }
        return undefined
      })
      const controller = new AbortController()
      const running = startOutboundRunner({
        adapters: new Map([[a.id, a]]),
        signal: controller.signal,
        pollIntervalMs: 10,
      })
      try {
        for (let i = 0; i < 500 && !(await getDb().outboundQueue.get(row.id))?.pendingReceipt; i++)
          await new Promise((r) => setTimeout(r, 2))
        expect((await getDb().outboundQueue.get(row.id))?.pendingReceipt?.id).toBe("audit")
        if (timing === "restart") {
          controller.abort()
          await running
          await a.stop()
          a = adapter({ transportMode: "webhook" })
          await a.start(ctx)
        }
        if (timing !== "early") deliver()
        for (
          let i = 0;
          i < 500 && (await getDb().outboundQueue.get(row.id))?.status !== "sent";
          i++
        )
          await new Promise((r) => setTimeout(r, 2))
        expect(await getDb().outboundQueue.get(row.id)).toMatchObject({
          status: "sent",
          platformMessageId: "channel:channel:delivered",
        })
        expect(
          await wasDeliveredByUs("qq-1", row.conversationKey, "channel:channel:delivered")
        ).toBe(true)
        expect(httpCalls()).toHaveLength(1)
      } finally {
        controller.abort()
        await running
        await a.stop()
      }
    }
  )
  it.each([
    [200, { err_code: 10001, message: "secret-provider-detail" }],
    [202, { data: { url: "https://qun.qq.com/qunpro/robot/qunshare" } }],
  ])("does not return a link for HTTP%s nondefinitive/business failures", async (status, body) => {
    const a = adapter({ transportMode: "webhook" })
    await a.start(fakeCtx())
    try {
      mockInvoke.mockResolvedValueOnce(httpResp(status, body))
      const { executeConnectorManagement } = await import("@/lib/connectors/management")
      await expect(
        executeConnectorManagement(a, {
          operation: "links.create",
          input: { purpose: "add-contact" },
        })
      ).rejects.toThrow(/^QQ management request failed(?: \(code \d+\))?$/)
      expect(httpCalls()).toHaveLength(1)
    } finally {
      await a.stop()
    }
  })
  it("generates a link through shared management and preserves verified-transport friend attribution through the bus", async () => {
    const bus = getBus(),
      observed = jest.fn()
    bus.subscribeInbound(observed)
    const friend = {
      op: 0,
      t: "FRIEND_ADD",
      id: "friend-referral",
      d: {
        openid: "new-user",
        timestamp: Math.floor(Date.now() / 1000),
        scene: 2003,
        scene_param: "campaign",
        short_code: "short",
        auth_token: "secret",
      },
    }
    // The native verified Webhook seam is exercised by transport-webhook.test;
    // this test drives its actual adapter consumer, parser, bus and durable audit.
    mockStartGateway.mockReturnValue({
      selfId: "bot",
      dispatches: fakeDispatches(() => new Promise(() => {})),
    })
    const a = adapter({ transportMode: "webhook" })
    const ctx = {
      emit: (event: NormalizedInboundEvent) => bus.dispatchInboundFull(event),
    } as AdapterContext
    await a.start(ctx)
    try {
      mockInvoke.mockResolvedValueOnce(
        httpResp(200, { data: { url: "https://qun.qq.com/qunpro/robot/qunshare?data=campaign" } })
      )
      const { executeConnectorManagement } = await import("@/lib/connectors/management")
      await expect(
        executeConnectorManagement(a, {
          operation: "links.create",
          input: { purpose: "add-contact", state: "campaign" },
        } as never)
      ).resolves.toMatchObject({ link: { purpose: "add-contact" } })
      expect(httpCalls().map((call) => [call.method, call.url, JSON.parse(call.body!)])).toEqual([
        ["POST", "https://api.bot.qq.com/v2/generate_url_link", { callback_data: "campaign" }],
      ])
      const callback = (listen as jest.Mock).mock.calls.find(
        ([name]) => name === "connectors://webhook/qq-1"
      )?.[1]
      expect(callback).toBeDefined()
      callback({ payload: friend })
      for (let i = 0; i < 100 && !observed.mock.calls.length; i++)
        await new Promise((r) => setTimeout(r, 1))
      expect(observed).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "system",
          referral: { source: "2003", state: "campaign" },
          segments: [],
          plainText: "",
        })
      )
      for (let i = 0; i < 100; i++) {
        const audit = await getDb().connectorAudit.where("adapterId").equals("qq-1").toArray()
        if (audit.some((row) => row.kind === "inbound.lifecycle")) break
        await new Promise((r) => setTimeout(r, 1))
      }
      const audit = await getDb().connectorAudit.where("adapterId").equals("qq-1").toArray()
      expect(audit).toContainEqual(
        expect.objectContaining({
          kind: "inbound.lifecycle",
          fields: expect.objectContaining({ referral: { source: "2003", state: "campaign" } }),
        })
      )
      expect(await getDb().messages.count()).toBe(0)
      expect(await getDb().outboundQueue.count()).toBe(0)
      expect(httpCalls()).toHaveLength(1)
    } finally {
      await a.stop()
    }
  })
  it.each(
    [false, true].flatMap((provenance) =>
      (["approve", "cancel"] as const).map((choice) => ({ choice, provenance }))
    )
  )(
    "routes shared skill confirmation $choice through a queued native QQ card (provenance: $provenance)",
    async ({ choice, provenance }) => {
      const { z } = await import("zod")
      const { registerBuiltInSkill } = await import("@/lib/skills/built-in/registry")
      const { runBuiltInSkill } = await import("@/lib/skills/built-in/dispatcher")
      const { resolveBuiltInSkillContext } = await import("@/lib/skills/built-in/context")
      const { registerImElicitationContext } =
        await import("@/lib/connectors/hitl/im-elicitation-context")
      const { buildConfirmSurface } = await import("@/lib/skills/built-in/_shared/confirm-surface")
      const { upsertByConversationKey } = await import("@/lib/db/conversation-overrides")
      const { startToolExecutionRun, finishToolExecutionRun } =
        await import("@/lib/execution/acting-authority")
      const id = `im.g8_confirmation_${choice}`,
        key = "qq-official:qq-1:UO",
        sessionId = `skill-session-${choice}`
      const execute = jest.fn(async () => ({ changed: true }))
      registerBuiltInSkill({
        id,
        family: "im",
        platforms: "any",
        mcpToolName: id.replaceAll(".", "_"),
        label: { en: "Manage resource", "zh-CN": "管理资源" },
        description: { en: "Test mutation", "zh-CN": "测试变更" },
        mutation: "destructive",
        imAccess: "opt-in",
        inputSchema: z.object({}),
        execute,
        hitlSurface: () =>
          buildConfirmSurface({
            surfaceId: `confirm-${choice}`,
            title: "Manage resource",
            summary: "Apply the requested change",
          }),
      })
      const ref = {
        platform: "qq-official" as const,
        adapterId: "qq-1",
        scene: "c2c",
        sceneId: "UO",
        msgId: "in-1",
        receivedAt: Date.now(),
      }
      await getDb().sessions.put({
        id: sessionId,
        title: "Skill session",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        platformBinding: {
          adapterId: "qq-1",
          platform: "qq-official",
          conversationKey: key,
          conversationRef: ref,
        },
      } as never)
      await upsertByConversationKey({
        conversationKey: key,
        sessionId,
        allowedBuiltInSkillIds: [id],
      })
      const unregister = registerImElicitationContext({
        sessionId,
        adapterId: "qq-1",
        conversationKey: key,
        conversationRef: ref,
        initiatorUserId: "human",
      })
      const a = adapter(),
        bus = getBus()
      bus.registerAdapter(a)
      const original = provenance
        ? await startToolExecutionRun(sessionId, { localAuthorization: LOCAL_PERSON_RUN })
        : undefined
      try {
        const confirmation = await runBuiltInSkill(
          id,
          {},
          await resolveBuiltInSkillContext(sessionId)
        )
        if (!provenance) {
          expect(confirmation).toMatchObject({ status: "error" })
          expect(
            (await getDb().outboundQueue.toArray()).every((row) =>
              row.request.segments.every((segment) => segment.type !== "a2ui")
            )
          ).toBe(true)
          return
        }
        expect(confirmation).toMatchObject({ status: "pending_hitl" })
        if (original) await finishToolExecutionRun(original.id)
        const [job] = await getDb().outboundQueue.toArray()
        expect(job.request.segments[0]).toMatchObject({ type: "a2ui" })
        mockInvoke.mockResolvedValue(httpResp(200, { id: "card" }))
        expect((await a.send(job.request)).ok).toBe(true)
        const payload = JSON.parse(httpCalls().at(-1)!.body!)
        const button = payload.keyboard.content.rows[0].buttons[choice === "approve" ? 0 : 1]
        const callback = await resolveQQInteraction("qq-1", "bot", {
          id: `press-${choice}`,
          scene: "c2c",
          sceneId: "UO",
          actorId: "human",
          buttonData: button.action.data,
          buttonId: button.id,
          messageId: "card",
          timestamp: Date.now(),
        })
        expect(callback).not.toBeNull()
        await bus.dispatchConnectorCallback(callback!)
        expect(
          (await getDb().connectorAudit.toArray()).filter(
            (row) => row.kind === "builtin_skill_failed"
          )
        ).toEqual([])
        expect(execute).toHaveBeenCalledTimes(choice === "approve" ? 1 : 0)
        expect(
          await resolveQQInteraction("qq-1", "bot", {
            id: `second-${choice}`,
            scene: "c2c",
            sceneId: "UO",
            actorId: "human",
            buttonData: button.action.data,
            timestamp: Date.now(),
          })
        ).toBeNull()
      } finally {
        unregister()
      }
    }
  )
  it("stops a paced multipart proactive send when its adapter generation ends", async () => {
    const a = adapter()
    await startWithDispatch(a, C2C_DISPATCH)
    let first!: () => void
    const sentFirst = new Promise<void>((resolve) => {
      first = resolve
    })
    let count = 0
    mockInvoke.mockImplementation(async (_command, args) => {
      const path = args.req.url as string
      if (path.endsWith("/bot_state"))
        return httpResp(200, { allow_proactive_msg: true, member_role: "admin" })
      if (path.endsWith("/files")) return httpResp(200, { file_info: "image" })
      if (path.endsWith("/messages")) {
        count++
        if (count === 1) first()
        return httpResp(200, { id: `sent-${count}` })
      }
      throw new Error("Unexpected endpoint")
    })
    const pending = a.send(
      sendReq({
        sendOptions: { mode: "proactive" },
        segments: [
          { type: "markdown", md: "Hello" },
          { type: "image", url: "https://example.org/image.png" },
        ],
      })
    )
    await sentFirst
    await new Promise((resolve) => setTimeout(resolve, 50))
    await a.stop()
    await startWithDispatch(a, C2C_DISPATCH)
    expect(await pending).toMatchObject({
      error: { code: "reconciliation_required", retryable: false },
    })
    expect(count).toBe(1)
    await a.stop()
  })
  it.each([0, 1, 3, 7, 29.99, 30])(
    "enforces the C2C reengagement interval at day %s",
    async (days) => {
      const a = adapter()
      await startWithDispatch(a, C2C_DISPATCH)
      mockInvoke.mockResolvedValue(httpResp(200, { id: "reengagement" }))
      const request = sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "c2c",
          sceneId: "UO",
          msgId: "in-1",
          receivedAt: Date.now() - days * 86400_000,
        },
        sendOptions: { mode: "reengagement" },
      })
      try {
        expect((await a.send(request)).ok).toBe(days < 30)
        if (days < 30) {
          expect(JSON.parse(httpCalls()[0].body!)).toMatchObject({ is_wakeup: true })
          expect(
            await a.send({ ...request, metadata: { idempotencyKey: "second-wakeup" } })
          ).toMatchObject({ error: { code: "validation" } })
          expect(httpCalls()).toHaveLength(1)
        } else expect(httpCalls()).toHaveLength(0)
      } finally {
        await a.stop()
      }
    }
  )
  it("counts only broadcast-bearing parts toward the group's daily mention allowance", async () => {
    const a = adapter()
    await startWithDispatch(a, C2C_DISPATCH)
    mockInvoke.mockImplementation(async (_command, args) =>
      args.req.url.endsWith("/bot_state")
        ? httpResp(200, { member_role: "admin" })
        : args.req.url.endsWith("/files")
          ? httpResp(200, { file_info: "image" })
          : httpResp(200, { id: `sent-${httpCalls().length}` })
    )
    const req = sendReq({
      segments: [
        { type: "mention", userId: "", audience: "all" },
        { type: "markdown", md: "Announcement" },
        { type: "image", url: "https://example.org/image.png" },
      ],
    })
    expect((await a.send(req)).ok).toBe(true)
    expect((await a.send(req)).ok).toBe(true)
    expect(
      await a.send({ ...req, metadata: { idempotencyKey: "second-broadcast" } })
    ).toMatchObject({ error: { code: "validation", retryable: false } })
    expect(httpCalls().filter((call) => call.url.endsWith("/messages"))).toHaveLength(2)
    await a.stop()
  })
  it.each([
    // [recorded opt-in, live allow_proactive_msg, expected]
    [true, undefined, true],
    [false, undefined, false],
    [undefined, undefined, false],
    [undefined, true, true],
    [true, false, false],
    [false, true, false],
  ] as const)(
    "enforces C2C proactive consent (recorded %s, live %s) before native POST",
    async (recorded, live, allowed) => {
      const a = adapter()
      await startWithDispatch(a, C2C_DISPATCH)
      if (recorded !== undefined) {
        const event = parseQQDispatch("qq-1", "bot", {
          op: 0,
          id: "consent",
          t: recorded ? "C2C_MSG_RECEIVE" : "C2C_MSG_REJECT",
          d: { openid: "UO", timestamp: Math.floor(Date.now() / 1000) },
        } as never)!
        await captureSystemDeliveryContext(event)
      }
      mockInvoke.mockImplementation(async (_command, args) =>
        args.req.url.endsWith("/v2/users/UO/info")
          ? httpResp(200, live === undefined ? {} : { allow_proactive_msg: live })
          : httpResp(200, { id: "proactive" })
      )
      const request = sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "c2c",
          sceneId: "UO",
          msgId: "in-1",
          receivedAt: Date.now(),
        },
        sendOptions: { mode: "proactive" },
      })
      const result = await a.send(request)
      expect(result.ok).toBe(allowed)
      const posts = () => httpCalls().filter((call) => call.method === "POST")
      // A recorded rejection is decided locally, without asking the platform.
      if (recorded === false)
        expect(httpCalls().some((call) => call.url.endsWith("/info"))).toBe(false)
      if (allowed) {
        expect(JSON.parse(posts()[0].body!)).not.toHaveProperty("msg_id")
        expect((await adapter().send(request)).ok).toBe(true)
        expect(posts()).toHaveLength(1)
      } else expect(posts()).toHaveLength(0)
      await a.stop()
    }
  )
  it("refuses C2C proactive delivery without retry when the user is no longer a friend", async () => {
    const a = adapter()
    await startWithDispatch(a, C2C_DISPATCH)
    mockInvoke.mockImplementation(async (_command, args) =>
      args.req.url.endsWith("/info")
        ? httpResp(400, { code: 40184001, message: "无好友关系" })
        : httpResp(200, { id: "proactive" })
    )
    const result = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "c2c",
          sceneId: "UO",
          msgId: "in-1",
          receivedAt: Date.now(),
        },
        sendOptions: { mode: "proactive" },
      })
    )
    expect(result).toMatchObject({ ok: false, error: { code: "validation", retryable: false } })
    expect(httpCalls().filter((call) => call.method === "POST")).toHaveLength(0)
    await a.stop()
  })
  it("protects card and stream reusable media references, including padded tokens", async () => {
    const a = adapter()
    const reference = "qqbot-media://image/v1/token=="
    await expect(
      a.streamReply!({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "c2c",
          sceneId: "UO",
          msgId: "in-1",
          receivedAt: Date.now(),
        },
        streamKey: "unknown-asset",
        text: `![image](${reference})`,
      })
    ).rejects.toThrow(/unknown|expired/)
    expect(await getDb().inboundLedger.where("namespace").equals("qq-stream").count()).toBe(0)
    const req = sendReq({
      segments: [
        {
          type: "card",
          card: {
            kind: "qq-keyboard",
            payload: {
              markdown: { content: `![image](${reference})` },
              keyboard: {
                content: {
                  rows: [
                    {
                      buttons: [
                        {
                          id: "link",
                          render_data: { label: "Open", style: 1 },
                          action: { type: 0, data: "https://example.org", permission: { type: 2 } },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      ],
    })
    expect(await a.send(req)).toMatchObject({ error: { code: "validation" } })
    expect(mockInvoke).not.toHaveBeenCalled()
    const boundResource = (component: "Card" | "Image") =>
      sendReq({
        metadata: { idempotencyKey: `owned-${component}` },
        segments: [
          buildA2UISegment(`owned-${component}`, {
            rootId: "root",
            dataModel: { resource: reference },
            components: {
              root:
                component === "Card"
                  ? { component, title: "Owned image", image: { path: "/resource" } }
                  : { component, src: { path: "/resource" }, alt: "Owned image" },
            },
          }),
        ],
      })
    await rememberConnectorAssets("qq-other", [
      { adapterId: "qq-other", id: "image", reference, expiresAt: Date.now() + 60000 },
    ])
    for (const component of ["Card", "Image"] as const) {
      expect(await a.send(boundResource(component))).toMatchObject({
        error: { code: "validation" },
      })
      expect(httpCalls()).toHaveLength(0)
    }
    await rememberConnectorAssets("qq-1", [
      { adapterId: "qq-1", id: "image", reference, expiresAt: Date.now() + 60000 },
    ])
    mockInvoke.mockResolvedValue(httpResp(200, { id: "sent" }))
    expect((await a.send(req)).ok).toBe(true)
    for (const component of ["Card", "Image"] as const) {
      expect((await a.send(boundResource(component))).ok).toBe(true)
      const payload = JSON.parse(httpCalls().at(-1)!.body!)
      expect(payload.msg_type).toBe(2)
      expect(payload.markdown.content).toContain(reference)
    }
  })
  it("isolates passive plugin observers from the trusted event and each other", async () => {
    const bus = getBus(),
      observed = jest.fn(),
      handler = jest.fn().mockResolvedValue(undefined)
    bus.setInboundHandler(handler)
    bus.subscribeInbound((event) => {
      event.messageId = "forged"
      event.deliveryPermissionChange = { proactive: true }
    })
    bus.subscribeInbound(observed)
    const event = parseQQDispatch("qq-1", "bot", C2C_DISPATCH)!
    await bus.dispatchInbound(event)
    expect(observed.mock.calls[0][0].messageId).toBe("in-1")
    expect(handler.mock.calls[0][0].deliveryPermissionChange).toBeUndefined()
  })
  it.each(["group", "c2c"] as const)(
    "never turns arbitrary %s segment paths into privileged filesystem reads",
    async (scene) => {
      for (const url of [
        "/etc/passwd",
        "file:///etc/passwd",
        "C:\\private\\secret.txt",
        "file://localhost/etc/passwd",
      ]) {
        const result = await adapter().send(
          sendReq({
            conversationRef: {
              platform: "qq-official",
              adapterId: "qq-1",
              scene,
              sceneId: "target",
              msgId: "trigger",
            },
            segments: [
              { type: "file", url, name: "file.txt", mimeType: "text/plain", sizeBytes: 1 },
            ],
          })
        )
        expect(result).toMatchObject({ ok: false, error: { code: "validation", retryable: false } })
      }
      expect(mockInvoke).not.toHaveBeenCalled()
      expect(qqPassiveReplyCount("trigger")).toBe(0)
    }
  )

  it.each(["group", "c2c"] as const)(
    "uploads %s inline files on the native host before the passive message",
    async (scene) => {
      mockInvoke.mockImplementation(async (command: string) =>
        command === "connectors_media_upload"
          ? JSON.stringify(httpResp(200, { file_info: "binary-file" }))
          : httpResp(200, { id: "sent" })
      )
      const result = await adapter().send(
        sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene,
            sceneId: "target",
            msgId: "trigger",
            qqMsgIndex: "REFIDX_trigger",
          },
          replyTo: { messageId: "trigger" },
          segments: [
            {
              type: "file",
              url: "data:application/octet-stream;base64,AP+AQQ==",
              name: "sample.bin",
              mimeType: "application/octet-stream",
              sizeBytes: 4,
            },
          ],
        })
      )
      expect(result).toMatchObject({ ok: true, platformMessageId: `${scene}:target:sent` })
      expect(mockInvoke).toHaveBeenCalledWith("connectors_media_upload", {
        req: expect.objectContaining({
          uploadUrl: `https://api.bot.qq.com/v2/${scene === "group" ? "groups" : "users"}/target/files`,
          qq: { fileType: 4, fileName: "sample.bin" },
          sourceUrl: "data:application/octet-stream;base64,AP+AQQ==",
          responseMode: "http",
          headers: expect.objectContaining({ Authorization: "QQBot tok" }),
        }),
      })
      expect(JSON.parse(httpCalls()[0].body!)).toMatchObject({
        msg_id: "trigger",
        msg_type: 7,
        media: { file_info: "binary-file" },
        message_reference: { message_id: "REFIDX_trigger" },
      })
      expect(qqPassiveReplyCount("trigger")).toBe(1)
    }
  )

  it("refreshes one native upload token rejection without reserving a message slot on failure", async () => {
    let uploads = 0
    mockInvoke.mockImplementation(async (command: string) =>
      command === "connectors_media_upload"
        ? JSON.stringify(
            httpResp(
              200,
              ++uploads === 1 ? { err_code: 11243, message: "expired" } : { file_info: "ready" }
            )
          )
        : httpResp(200, { id: "sent" })
    )
    const accessToken = jest.fn().mockResolvedValueOnce("old").mockResolvedValue("new")
    const clearTokenCache = jest.fn()
    const request = sendReq({
      segments: [
        {
          type: "file",
          url: "data:application/pdf;base64,aGk=",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1,
        },
      ],
    })
    expect((await adapter({ accessToken, clearTokenCache }).send(request)).ok).toBe(true)
    expect(clearTokenCache).toHaveBeenCalledTimes(1)
    expect(uploads).toBe(2)
    expect(qqPassiveReplyCount("m1")).toBe(1)
    const failedUploadRequest = sendReq({
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq-1",
        scene: "group",
        sceneId: "GO",
        msgId: "m2",
        receivedAt: Date.now(),
      },
      segments: request.segments,
    })
    mockInvoke.mockImplementation(async () =>
      JSON.stringify(httpResp(200, { err_code: 40093002, message: "daily quota" }))
    )
    expect(await adapter().send(failedUploadRequest)).toMatchObject({ ok: false })
    expect(qqPassiveReplyCount("m2")).toBe(0)
  })

  it.each(["C2C_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE"])(
    "uses confirmed Webhook identity for native %s replies to the bot",
    async (t) => {
      const scene = t === "C2C_MESSAGE_CREATE" ? "c2c" : "group"
      const send = sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "initial",
        },
      })
      mockInvoke.mockResolvedValue(
        httpResp(200, { id: "bot-answer", ext_info: { ref_idx: "REFIDX_bot==" } })
      )
      expect((await adapter().send(send)).ok).toBe(true)
      const handlers: Array<(event: { payload: unknown }) => void> = []
      jest.mocked(listen).mockImplementation(async (_name, handler) => {
        handlers.push(handler as (event: { payload: unknown }) => void)
        return jest.fn()
      })
      const a = adapter({ transportMode: "webhook", selfId: async () => "confirmed-bot" })
      const ctx = fakeCtx()
      try {
        await a.start(ctx)
        for (let i = 0; i < 30 && !handlers.length; i++)
          await new Promise((resolve) => setTimeout(resolve, 5))
        handlers[0]({
          payload: {
            op: 0,
            t,
            d: {
              id: "quote",
              group_openid: "target",
              author: { user_openid: "target", member_openid: "member" },
              content: "follow up",
              message_type: 103,
              message_scene: { ext: ["msg_idx=REFIDX_quote==", "ref_msg_idx=REFIDX_bot=="] },
              msg_elements: [{ content: "bot answer" }],
            },
          },
        })
        for (let i = 0; i < 30 && !(ctx.emit as jest.Mock).mock.calls.length; i++)
          await new Promise((resolve) => setTimeout(resolve, 5))
        const event = (ctx.emit as jest.Mock).mock.calls[0][0] as NormalizedInboundEvent
        expect(event.selfId).toBe("confirmed-bot")
        expect(event.replyTo?.messageId).toBe("bot-answer")
        const candidates = inboundReplyLookupIds(event)
        const delivered = await Promise.all(
          candidates.map((id) => wasDeliveredByUs("qq-1", event.conversationKey, id))
        )
        expect(delivered).toContain(true)
        // Exercise the shared bus's exact delivered-parent rule, then the real evaluator.
        event.replyTo!.parentSenderId = delivered.includes(true) ? event.selfId : undefined
        expect(
          evaluatePolicy(
            { rules: [{ kind: "reply-to-bot" }], blockers: [], storeUnmatchedInDraftMode: false },
            event,
            { recentBotReplyAtByConversation: {}, recentByUserAndChannel: {} }
          ).matched
        ).toBe(true)
      } finally {
        await a.stop()
        jest.mocked(listen).mockReset()
      }
    }
  )

  it("keeps quote indexes through durable job compaction and stored-text replay", async () => {
    const event = parseQQDispatch("qq-1", "bot", {
      ...C2C_DISPATCH,
      d: {
        ...C2C_DISPATCH.d,
        message_scene: { ext: ["msg_idx=REFIDX_current==", "auth_token=secret"] },
      },
    })!
    const { job } = await ensureConnectorInboundJob(event, "queue", { historyOnly: true })
    expect(job.sourceMessageId).toBe("in-1")
    expect(job.event.conversationRef).toMatchObject({
      msgId: "in-1",
      qqMsgIndex: "REFIDX_current==",
    })
    expect(job.event.raw).toBeUndefined()
    const replay = inboundEventFromStoredMessage(event, {
      parts: inboundEventToStoredParts(event),
    } as never)
    expect(replay.conversationRef.qqMsgIndex).toBe("REFIDX_current==")
    mockInvoke.mockResolvedValue(httpResp(200, { id: "answer" }))
    expect(
      await adapter().send(
        sendReq({ conversationRef: replay.conversationRef, replyTo: { messageId: "in-1" } })
      )
    ).toMatchObject({ ok: true })
    expect(JSON.parse(httpCalls()[0].body!)).toMatchObject({
      msg_id: "in-1",
      message_reference: { message_id: "REFIDX_current==" },
    })
  })

  it("keeps confirmed earlier-part quote indexes when a later part fails", async () => {
    let sent = 0
    mockInvoke.mockImplementation(async (_command: string, args: { req: { url: string } }) =>
      args.req.url.endsWith("/files")
        ? httpResp(200, { file_info: "file" })
        : ++sent === 1
          ? httpResp(200, { id: "first", ext_info: { ref_idx: "REFIDX_first" } })
          : httpResp(400, { err_code: 40001, message: "rejected" })
    )
    const result = await adapter().send(
      sendReq({
        segments: [
          { type: "markdown", md: "first" },
          { type: "image", url: "https://cdn.example.org/p.png" },
        ],
      })
    )
    expect(result).toMatchObject({
      ok: false,
      platformMessageId: "group:GO:first",
      error: { code: "reconciliation_required", retryable: false },
    })
    expect(
      await findQQReference(
        { adapterId: "qq-1", scene: "group", sceneId: "GO" },
        { referenceIndex: "REFIDX_first" }
      )
    ).toMatchObject({ messageId: "first" })
    expect(await wasDeliveredByUs("qq-1", "qq-official:qq-1:GO", "group:GO:first")).toBe(true)
  })

  it("does not persist a quote alias for an unconfirmed asynchronous send", async () => {
    mockInvoke.mockResolvedValue(
      httpResp(202, { id: "pending", ext_info: { ref_idx: "REFIDX_pending" } })
    )
    expect(await adapter().send(sendReq())).toMatchObject({
      ok: false,
      error: { code: "reconciliation_required" },
    })
    expect(
      await findQQReference(
        { adapterId: "qq-1", scene: "group", sceneId: "GO" },
        { messageId: "pending" }
      )
    ).toBeUndefined()
    expect(await wasDeliveredByUs("qq-1", "qq-official:qq-1:GO", "group:GO:pending")).toBe(false)
  })

  it.each(["group", "c2c"] as const)(
    "persists every %s sent reference and quotes it after recreation",
    async (scene) => {
      let sent = 0
      mockInvoke.mockImplementation(async (_command: string, args: { req: { url: string } }) =>
        args.req.url.endsWith("/files")
          ? httpResp(200, { file_info: "file" })
          : httpResp(200, { id: `sent-${++sent}`, ext_info: { ref_idx: `REFIDX_sent-${sent}==` } })
      )
      const request = sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "trigger",
        },
        segments: [
          { type: "markdown", md: "**one**" },
          { type: "image", url: "https://cdn.example.org/image.png" },
        ],
      })
      expect(await adapter().send(request)).toMatchObject({
        ok: true,
        platformMessageId: `${scene}:target:sent-2`,
      })
      expect(
        await findQQReference(
          { adapterId: "qq-1", scene, sceneId: "target" },
          { messageId: "sent-1" }
        )
      ).toMatchObject({ referenceIndex: "REFIDX_sent-1==" })
      expect(
        await wasDeliveredByUs("qq-1", "qq-official:qq-1:target", `${scene}:target:sent-1`)
      ).toBe(true)
      const result = await adapter().send({
        ...request,
        segments: [{ type: "text", text: "follow up" }],
        replyTo: { messageId: `${scene}:target:sent-1` },
        metadata: { idempotencyKey: "next" },
      })
      expect(result.ok).toBe(true)
      expect(JSON.parse(httpCalls().at(-1)!.body!)).toMatchObject({
        msg_id: "trigger",
        message_reference: { message_id: "REFIDX_sent-1==" },
      })
    }
  )

  it("records inbound indexes before admission and resolves native replies to actual message IDs", async () => {
    await recordQQReference(
      { adapterId: "qq-1", scene: "c2c", sceneId: "UO" },
      "previous-real-id",
      "REFIDX_parent=="
    )
    const a = adapter()
    const ctx = fakeCtx()
    let yielded = false
    mockStartGateway.mockReturnValue({
      selfId: "bot",
      dispatches: fakeDispatches(() => {
        if (yielded) return new Promise(() => {})
        yielded = true
        return Promise.resolve({
          done: false,
          value: {
            ...C2C_DISPATCH,
            d: {
              ...C2C_DISPATCH.d,
              message_type: 103,
              message_scene: { ext: ["msg_idx=REFIDX_current==", "ref_msg_idx=REFIDX_parent=="] },
              msg_elements: [{ content: "parent" }],
            },
          },
        })
      }),
    })
    await a.start(ctx)
    for (let i = 0; i < 30 && !(ctx.emit as jest.Mock).mock.calls.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(ctx.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "in-1",
        replyTo: { messageId: "previous-real-id", snippet: "parent" },
      })
    )
    const emitted = (ctx.emit as jest.Mock).mock.calls[0][0]
    expect(inboundReplyLookupIds(emitted)).toEqual(["previous-real-id", "c2c:UO:previous-real-id"])
    expect(
      await resolveInboundReplyTo({
        event: emitted,
        findParent: async (id) =>
          id === "previous-real-id"
            ? { id: "local-parent", parts: [{ type: "text", text: "stored parent" }] }
            : undefined,
      })
    ).toEqual({
      messageId: "local-parent",
      preview: "stored parent",
      platformMessageId: "previous-real-id",
    })
    expect(
      await findQQReference(
        { adapterId: "qq-1", scene: "c2c", sceneId: "UO" },
        { messageId: "in-1" }
      )
    ).toMatchObject({ referenceIndex: "REFIDX_current==" })
    await a.stop()
  })

  it("refuses unavailable or cross-conversation quote indexes before HTTP", async () => {
    await recordQQReference(
      { adapterId: "qq-1", scene: "group", sceneId: "different" },
      "older",
      "REFIDX_other"
    )
    for (const messageId of ["older", "group:different:older"]) {
      const result = await adapter().send(sendReq({ replyTo: { messageId } }))
      expect(result).toMatchObject({ ok: false, error: { code: "validation", retryable: false } })
    }
    expect(httpCalls()).toHaveLength(0)
  })

  it.each(["group", "c2c"] as const)(
    "uploads once and sends native Markdown/media parts in %s order",
    async (scene) => {
      let sent = 0
      mockInvoke.mockImplementation(async (_command: string, args: { req: { url: string } }) =>
        args.req.url.endsWith("/files")
          ? httpResp(200, { file_info: "file" })
          : httpResp(200, { id: `sent-${++sent}` })
      )
      const result = await adapter().send(
        sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene,
            sceneId: "target",
            msgId: "mixed-md",
          },
          segments: [
            { type: "markdown", md: "**before**" },
            { type: "image", url: "https://cdn.example.org/a.png" },
            { type: "markdown", md: "_after_" },
          ],
        })
      )
      expect(result).toMatchObject({ ok: true, platformMessageId: `${scene}:target:sent-3` })
      const calls = httpCalls()
      expect(calls).toHaveLength(4)
      expect(calls[0].url).toMatch(/\/files$/)
      const bodies = calls.slice(1).map((call) => JSON.parse(call.body!) as Record<string, unknown>)
      expect(bodies.map((body) => body.msg_type)).toEqual([2, 7, 2])
      expect(bodies[0].markdown).toEqual({ content: "**before**" })
      expect(bodies[1].media).toEqual({ file_info: "file" })
      expect(bodies[2].markdown).toEqual({ content: "_after_" })
      for (const body of [bodies[0], bodies[2]]) {
        expect(body).not.toHaveProperty("content")
        expect(body).not.toHaveProperty("media")
        expect(body.msg_id).toBe("mixed-md")
      }
      expect(qqPassiveReplyCount("mixed-md")).toBe(3)
    }
  )

  it("rejects an over-budget C2C Markdown/media reply before HTTP or reservations", async () => {
    const result = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "c2c",
          sceneId: "user",
          msgId: "budget-md",
        },
        segments: [
          { type: "markdown", md: "one" },
          { type: "image", url: "https://cdn.example.org/a.png" },
          { type: "markdown", md: "two" },
          { type: "image", url: "https://cdn.example.org/b.png" },
          { type: "markdown", md: "three" },
        ],
      })
    )
    expect(result).toMatchObject({ ok: false, error: { code: "validation", retryable: false } })
    expect(httpCalls()).toHaveLength(0)
    expect(qqPassiveReplyCount("budget-md")).toBe(0)
  })

  it("surfaces native Markdown rejection without silently resending a text alternative", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { err_code: 304036, message: "Markdown denied" }))
    expect(
      await adapter().send(sendReq({ segments: [{ type: "markdown", md: "**answer**" }] }))
    ).toMatchObject({
      ok: false,
      error: { code: "platform_4xx", retryable: false },
    })
    expect(httpCalls()).toHaveLength(1)
    expect(JSON.parse(httpCalls()[0].body!).msg_type).toBe(2)
  })

  it("does not treat HTTP 202 with a provisional id and zero code as delivered", async () => {
    mockInvoke.mockResolvedValue(httpResp(202, { id: "pending-id", err_code: 0 }))
    expect(await adapter().send(sendReq())).toMatchObject({
      ok: false,
      error: { code: "reconciliation_required", retryable: false },
    })
    expect(httpCalls()).toHaveLength(1)
  })

  it("refreshes a repeated HTTP-200 token rejection only once", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { err_code: 11243, message: "invalid token" }))
    const clearTokenCache = jest.fn()
    expect(await adapter({ clearTokenCache }).send(sendReq())).toMatchObject({
      ok: false,
      error: { code: "auth_failed", retryable: false },
    })
    expect(httpCalls()).toHaveLength(2)
    expect(clearTokenCache).toHaveBeenCalledTimes(1)
  })

  it("gates and emits full-group Webhook events using confirmed identity without inventing mentions", async () => {
    const handlers: Array<(event: { payload: unknown }) => void> = []
    const unlisten = jest.fn()
    jest.mocked(listen).mockImplementation(async (_name, handler) => {
      handlers.push(handler as (event: { payload: unknown }) => void)
      return unlisten
    })
    let confirmedIdentity = ""
    const a = adapter({ transportMode: "webhook", selfId: async () => confirmedIdentity })
    const ctx = fakeCtx()
    try {
      await a.start(ctx)
      await new Promise((resolve) => setTimeout(resolve, 0))
      for (const mentioned of [false, true]) {
        confirmedIdentity = mentioned ? "bot-openid" : ""
        handlers[0]({
          payload: {
            op: 0,
            t: "GROUP_MESSAGE_CREATE",
            d: {
              id: mentioned ? "mentioned" : "unmentioned",
              group_openid: "group",
              content: "hello",
              mentions: mentioned ? [{ member_openid: "bot-openid" }] : [],
            },
          },
        })
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ctx.emit).toHaveBeenCalledTimes(2)
      expect(
        jest.mocked(ctx.emit).mock.calls.map(([event]) => event.mentions.selfMentioned)
      ).toEqual([false, true])
      expect(gateInboundEvent).toHaveBeenCalledTimes(2)
    } finally {
      await a.stop()
      jest.mocked(listen).mockReset()
    }
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    "subscribes to private-guild events only for explicit opt-in=%s",
    async (enabled) => {
      const a = adapter({ receiveGuildMessages: enabled })
      await startWithDispatch(a, C2C_DISPATCH)
      expect(mockStartGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          intents:
            (1 << 30) | (1 << 25) | (1 << 12) | (1 << 26) | (1 << 24) | (enabled ? 1 << 9 : 0),
        })
      )
      await a.stop()
    }
  )

  it.each([null, [], "bad json", {}])(
    "does not claim delivery for malformed or incomplete success bodies: %j",
    async (body) => {
      mockInvoke.mockResolvedValue(httpResp(200, body))
      expect(await adapter().send(sendReq())).toMatchObject({
        ok: false,
        error: { code: "reconciliation_required", retryable: false },
      })
    }
  )

  it("treats a duplicate rejection as ambiguous delivery without resending", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { err_code: 40054005, message: "duplicate" }))
    expect(await adapter().send(sendReq())).toMatchObject({
      ok: false,
      error: { code: "reconciliation_required", retryable: false },
    })
    expect(httpCalls()).toHaveLength(1)
  })

  it("rejects media-upload business errors before sending or reserving a reply", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { err_code: 850031, message: "too large" }))
    const result = await adapter().send(
      sendReq({ segments: [{ type: "image", url: "https://cdn.example.org/a.png" }] })
    )
    expect(result).toMatchObject({ ok: false, error: { code: "platform_4xx", retryable: false } })
    expect(result.error?.message).toContain("850031")
    expect(httpCalls()).toHaveLength(1)
    expect(httpCalls()[0].url).toContain("/files")
    expect(qqPassiveReplyCount("m1")).toBe(0)
  })

  it.each([200, 400])(
    "rejects HTTP %s err_code failures and preserves body trace_id",
    async (status) => {
      mockInvoke.mockResolvedValue(
        httpResp(status, {
          err_code: 40034005,
          code: 0,
          message: "expired",
          trace_id: "body-trace",
        })
      )
      const result = await adapter().send(sendReq())
      expect(result).toMatchObject({ ok: false, error: { code: "platform_4xx", retryable: false } })
      expect(result.error?.message).toContain("40034005")
      expect(result.error?.message).toContain("body-trace")
      expect(httpCalls()).toHaveLength(1)
    }
  )

  it.each([201, 202])(
    "requires reconciliation for HTTP %s pending message audits",
    async (status) => {
      mockInvoke.mockResolvedValue(
        httpResp(status, { err_code: 304024, message: "awaiting audit", trace_id: "audit-trace" })
      )
      const result = await adapter().send(sendReq())
      expect(result).toMatchObject({
        ok: false,
        error: { code: "reconciliation_required", retryable: false },
      })
      expect(result.error?.message).toContain("audit-trace")
      expect(result.error?.message).toContain("304024")
      expect(httpCalls()).toHaveLength(1)
    }
  )

  it("refreshes an HTTP-200 rejected token once and accepts a definitive send", async () => {
    mockInvoke
      .mockResolvedValueOnce(httpResp(200, { err_code: 11243, message: "bad token" }))
      .mockResolvedValueOnce(httpResp(200, { err_code: 0, id: "sent" }))
    const accessToken = jest.fn().mockResolvedValueOnce("old").mockResolvedValueOnce("fresh")
    const clearTokenCache = jest.fn()
    expect(await adapter({ accessToken, clearTokenCache }).send(sendReq())).toMatchObject({
      ok: true,
      platformMessageId: "group:GO:sent",
    })
    expect(clearTokenCache).toHaveBeenCalledTimes(1)
    expect(httpCalls().map((call) => call.body)).toHaveLength(2)
  })

  it("emits unmentioned full-group input without marking it as addressed to the bot", async () => {
    const a = adapter()
    const ctx = fakeCtx()
    mockStartGateway.mockReturnValue({
      selfId: "bot",
      dispatches: (async function* () {
        yield {
          op: 0,
          t: "GROUP_MESSAGE_CREATE",
          d: { id: "full-input", group_openid: "group", content: "hello all" },
        }
      })(),
    })
    await a.start(ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ctx.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "full-input",
        mentions: { selfMentioned: false, users: [] },
      })
    )
    await a.stop()
  })

  it("does not emit a stopped run's delayed admission or overwrite restart health", async () => {
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: (value: boolean) => void
    ;(gateInboundEvent as jest.Mock).mockImplementationOnce(() => {
      entered()
      return new Promise<boolean>((resolve) => {
        release = resolve
      })
    })
    mockStartGateway.mockReturnValueOnce({
      selfId: "bot",
      dispatches: (async function* () {
        yield C2C_DISPATCH
      })(),
    })
    const a = adapter(),
      old = fakeCtx(),
      current = fakeCtx()
    await a.start(old)
    await ready
    await a.stop()
    mockStartGateway.mockReturnValueOnce({
      selfId: "bot",
      dispatches: fakeDispatches(() => new Promise(() => {})),
    })
    await a.start(current)
    mockStartGateway.mock.calls[1][0].onHealth({ state: "running" })
    mockStartGateway.mock.calls[0][0].onHealth({ state: "degraded", reason: "stale" })
    release(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    try {
      expect(old.emit).not.toHaveBeenCalled()
      expect(current.emit).not.toHaveBeenCalled()
      expect(a.health().state).toBe("running")
    } finally {
      await a.stop()
    }
  })
  it("delivers recalls directly without media download or admission", async () => {
    const a = adapter()
    const context = fakeCtx()
    jest.mocked(gateInboundEvent).mockClear()
    jest.mocked(gateInboundEvent).mockResolvedValueOnce(false)
    let delivered = false
    mockStartGateway.mockReturnValue({
      selfId: "bot",
      dispatches: fakeDispatches(() => {
        if (delivered) return new Promise(() => {})
        delivered = true
        return Promise.resolve({
          done: false,
          value: {
            op: 0,
            t: "PUBLIC_MESSAGE_DELETE",
            d: { message: { id: "parent", channel_id: "channel" } },
          },
        })
      }),
    })
    await a.start(context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(context.emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "delete", replacesMessageId: "parent" })
    )
    expect(httpCalls()).toEqual([])
    expect(gateInboundEvent).not.toHaveBeenCalled()
    await a.stop()
  })
  it.each(["group", "c2c"])(
    "uploads public media before sending a passive %s message",
    async (scene) => {
      mockInvoke
        .mockResolvedValueOnce(httpResp(200, { file_info: "opaque-file", ttl: 3600 }))
        .mockResolvedValueOnce(httpResp(200, { id: "media-sent" }))
      const res = await adapter().send(
        sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene,
            sceneId: "target",
            msgId: "m1",
          },
          segments: [
            { type: "text", text: "caption" },
            { type: "image", url: "https://cdn.example.org/image.png" },
          ],
        })
      )
      expect(res.ok).toBe(true)
      const calls = httpCalls()
      expect(calls[0].url).toBe(
        `https://api.bot.qq.com/v2/${scene === "group" ? "groups" : "users"}/target/files`
      )
      expect(JSON.parse(calls[0].body!)).toEqual({
        file_type: 1,
        url: "https://cdn.example.org/image.png",
        srv_send_msg: false,
      })
      expect(JSON.parse(calls[1].body!)).toMatchObject({
        msg_type: 7,
        content: "caption",
        media: { file_info: "opaque-file" },
        msg_id: "m1",
      })
    }
  )

  it("sends multiple resources in order and requires reconciliation after partial failure", async () => {
    mockInvoke
      .mockResolvedValueOnce(httpResp(200, { file_info: "image" }))
      .mockResolvedValueOnce(httpResp(200, { file_info: "video" }))
      .mockResolvedValueOnce(httpResp(200, { id: "first" }))
      .mockResolvedValueOnce(httpResp(503, { message: "busy" }))
    const result = await adapter().send(
      sendReq({
        segments: [
          { type: "image", url: "https://cdn.example.org/a.png" },
          { type: "text", text: "second caption" },
          { type: "video", url: "https://cdn.example.org/b.mp4" },
        ],
      })
    )
    expect(result).toMatchObject({
      ok: false,
      platformMessageId: "group:GO:first",
      error: { code: "reconciliation_required", retryable: false },
    })
    const payloads = httpCalls().map((call) => JSON.parse(call.body!))
    expect(payloads[2]).toMatchObject({ content: " ", media: { file_info: "image" } })
    expect(payloads[3]).toMatchObject({ content: "second caption", media: { file_info: "video" } })
    expect(payloads[2].msg_seq).not.toBe(payloads[3].msg_seq)
  })

  it("does not consume reply slots when upload fails and retries a fresh upload", async () => {
    const a = adapter()
    const req = sendReq({
      segments: [{ type: "voice", url: "https://cdn.example.org/a.silk", mimeType: "audio/silk" }],
    })
    mockInvoke.mockResolvedValueOnce(httpResp(503, { message: "upload busy" }))
    expect((await a.send(req)).error?.retryable).toBe(true)
    expect(httpCalls()).toHaveLength(1)
    mockInvoke
      .mockResolvedValueOnce(httpResp(200, { file_info: "voice" }))
      .mockResolvedValueOnce(httpResp(200, { id: "voice-sent" }))
    expect((await a.send(req)).ok).toBe(true)
    expect(JSON.parse(httpCalls()[2].body!).msg_seq).toBe(qqPassiveMsgSeq("k"))
  })

  it("uses native image URLs for channel replies and rejects unsupported files before HTTP", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { id: "image" }))
    const result = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "channel",
          sceneId: "channel",
          msgId: "m1",
        },
        segments: [{ type: "image", url: "https://cdn.example.org/a.png" }],
      })
    )
    expect(result.ok).toBe(true)
    expect(JSON.parse(httpCalls()[0].body!)).toMatchObject({
      image: "https://cdn.example.org/a.png",
      msg_id: "m1",
    })
    mockInvoke.mockClear()
    const failed = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "channel",
          sceneId: "channel",
          msgId: "m1",
        },
        segments: [
          {
            type: "file",
            url: "https://cdn.example.org/a.pdf",
            name: "a.pdf",
            mimeType: "application/pdf",
            sizeBytes: 10,
          },
        ],
      })
    )
    expect(failed.error).toMatchObject({ code: "validation", retryable: false })
    expect(mockInvoke).not.toHaveBeenCalled()
  })
  it("exposes correct meta and initial health", () => {
    const a = adapter()
    expect(a.meta.type).toBe("qq-official")
    expect(a.meta.transportModes).toContain("gateway")
    expect(a.meta.capabilities).toContain("send.text")
    expect(a.health().state).toBe("starting")
  })

  it("send() POSTs a group message and returns the scene-qualified message id", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { id: "sent-1" }))
    const res = await adapter().send(sendReq())
    expect(res.ok).toBe(true)
    // Composite `${scene}:${sceneId}:${id}` — delete/reactions need the scene.
    expect(res.platformMessageId).toBe("group:GO:sent-1")
    const req = mockInvoke.mock.calls[0][1].req
    expect(req.url).toContain("/v2/groups/GO/messages")
    expect(req.headers.Authorization).toBe("QQBot tok")
    expect(JSON.parse(req.body)).toMatchObject({
      content: "hello",
      msg_type: 0,
      msg_id: "m1",
      msg_seq: qqPassiveMsgSeq("k"),
    })
  })

  it("send() requires reconciliation when a response has no definitive message id", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, {}))
    const res = await adapter().send(sendReq())
    expect(res).toMatchObject({
      ok: false,
      error: { code: "reconciliation_required", retryable: false },
    })
    expect(res.platformMessageId).toBeUndefined()
  })

  it("send() rejects an unaddressable ref", async () => {
    const res = await adapter().send({
      conversationRef: { platform: "qq-official", adapterId: "qq-1" },
      segments: [{ type: "text", text: "x" }],
      metadata: { idempotencyKey: "k" },
    })
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe("validation")
  })

  it("retries a 401 once with a fresh token and succeeds", async () => {
    mockInvoke
      .mockResolvedValueOnce(httpResp(401, { message: "token expired" }))
      .mockResolvedValueOnce(httpResp(200, { id: "sent-2" }))
    const res = await adapter().send(sendReq())
    expect(res.ok).toBe(true)
    expect(res.platformMessageId).toBe("group:GO:sent-2")
    expect(mockInvoke).toHaveBeenCalledTimes(2)
  })

  it("a 401 also evicts the injected token cache before the retry", async () => {
    mockInvoke
      .mockResolvedValueOnce(httpResp(401, { message: "token expired" }))
      .mockResolvedValueOnce(httpResp(200, { id: "sent-2" }))
    const clearTokenCache = jest.fn()
    const res = await adapter({ clearTokenCache }).send(sendReq())
    expect(res.ok).toBe(true)
    expect(clearTokenCache).toHaveBeenCalledTimes(1)
  })

  it("maps a persistent 401 to a non-retryable auth_failed after one retry", async () => {
    mockInvoke.mockResolvedValue(httpResp(401, { message: "bad token", code: 11244 }))
    const a = adapter()
    const res = await a.send(sendReq())
    expect(res.error?.code).toBe("auth_failed")
    expect(res.error?.retryable).toBe(false)
    // Exactly one retry — not an infinite refresh loop.
    expect(mockInvoke).toHaveBeenCalledTimes(2)
    // health() reports the stable code (localized by the Health UI and read by
    // the heartbeat sweep); the platform detail travels on the error message.
    expect(a.health().reason).toBe("auth_failed")
    expect(res.error?.message).toContain("failed: bad token")
  })

  it("maps a 429 to rate_limited", async () => {
    mockInvoke.mockResolvedValue(httpResp(429, { message: "slow" }))
    const res = await adapter().send(sendReq())
    expect(res.error?.code).toBe("rate_limited")
  })

  it("includes the platform code and X-Tps-trace-id in failure messages", async () => {
    mockInvoke.mockResolvedValue(
      httpResp(400, { message: "bad payload", code: 5003 }, { "X-Tps-trace-id": "TRACE-1" })
    )
    const res = await adapter().send(sendReq())
    expect(res.error?.code).toBe("platform_4xx")
    expect(res.error?.message).toContain("(code 5003)")
    expect(res.error?.message).toContain("[trace TRACE-1]")
  })

  it("reads a lowercased x-tps-trace-id header too", async () => {
    mockInvoke.mockResolvedValue(
      httpResp(400, { message: "bad", code: 1 }, { "x-tps-trace-id": "trace-lc" })
    )
    const res = await adapter().send(sendReq())
    expect(res.error?.message).toContain("[trace trace-lc]")
  })

  it("maps code 22009 on a passive reply to a distinct reply-window error", async () => {
    mockInvoke.mockResolvedValue(httpResp(400, { message: "msg limit exceed", code: 22009 }))
    const res = await adapter().send(sendReq())
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe("platform_4xx")
    expect(res.error?.retryable).toBe(false)
    expect(res.error?.message).toContain("reply window")
  })

  it("rejects a proactive send before HTTP dispatch", async () => {
    mockInvoke.mockResolvedValue(httpResp(400, { message: "msg limit exceed", code: 22009 }))
    const res = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "group",
          sceneId: "GO",
        },
      })
    )
    expect(res.error?.code).toBe("validation")
    expect(res.error?.retryable).toBe(false)
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})

describe("createQQOfficialAdapter — delete", () => {
  it("recalls a group message via DELETE /v2/groups/{openid}/messages/{id}", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, ""))
    await adapter().delete!("group:GO:sent-1")
    const [call] = httpCalls()
    expect(call.method).toBe("DELETE")
    expect(call.url).toBe("https://api.bot.qq.com/v2/groups/GO/messages/sent-1")
    expect(call.body).toBeUndefined()
  })

  it("recalls c2c / channel / direct messages on their scene endpoints (hidetip on guild)", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, ""))
    const a = adapter()
    await a.delete!("c2c:UO:m1")
    await a.delete!("channel:CH:m2")
    await a.delete!("direct:GUILD:m3")
    const urls = httpCalls().map((c) => c.url.replace("https://api.bot.qq.com", ""))
    expect(urls).toEqual([
      "/v2/users/UO/messages/m1",
      "/channels/CH/messages/m2?hidetip=false",
      "/dms/GUILD/messages/m3?hidetip=false",
    ])
  })

  it("throws on a bare (undecodable) message id without calling the platform", async () => {
    await expect(adapter().delete!("sent-1")).rejects.toThrow(/scene:sceneId:id/)
    expect(httpCalls()).toHaveLength(0)
  })

  it("retries a 401 once with a fresh token, then surfaces the failure", async () => {
    mockInvoke
      .mockResolvedValueOnce(httpResp(401, { message: "expired" }))
      .mockResolvedValueOnce(httpResp(200, ""))
    await expect(adapter().delete!("group:GO:m1")).resolves.toBeUndefined()
    expect(httpCalls()).toHaveLength(2)

    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(httpResp(404, { message: "gone", code: 50006 }))
    await expect(adapter().delete!("group:GO:m1")).rejects.toThrow(/gone \(code 50006\)/)
  })
})

describe("createQQOfficialAdapter — reactions (channel scene only)", () => {
  it("addReaction PUTs /channels/{c}/messages/{m}/reactions/{type}/{id} and returns the emoji as reactionId", async () => {
    mockInvoke.mockResolvedValue(httpResp(204, ""))
    const ref = await adapter().addReaction!("channel:CH:m9", "1:4")
    const [call] = httpCalls()
    expect(call.method).toBe("PUT")
    expect(call.url).toBe("https://api.bot.qq.com/channels/CH/messages/m9/reactions/1/4")
    expect(ref).toEqual({ reactionId: "1:4" })
  })

  it("removeReaction DELETEs the same path", async () => {
    mockInvoke.mockResolvedValue(httpResp(204, ""))
    await adapter().removeReaction!("channel:CH:m9", "2:128512")
    const [call] = httpCalls()
    expect(call.method).toBe("DELETE")
    expect(call.url).toBe("https://api.bot.qq.com/channels/CH/messages/m9/reactions/2/128512")
  })

  it("throws unsupported for non-channel scenes and on malformed ids / emoji", async () => {
    const a = adapter()
    await expect(a.addReaction!("group:GO:m1", "1:4")).rejects.toThrow(/unsupported/)
    await expect(a.removeReaction!("c2c:UO:m1", "1:4")).rejects.toThrow(/unsupported/)
    await expect(a.addReaction!("m1", "1:4")).rejects.toThrow(/scene:sceneId:id/)
    await expect(a.addReaction!("channel:CH:m1", "👍")).rejects.toThrow(/<type>:<id>/)
    expect(httpCalls()).toHaveLength(0)
  })
})

describe("createQQOfficialAdapter — typing (c2c only)", () => {
  it("sends a msg_type 6 input_notify passive reply for a fresh c2c inbound", async () => {
    const a = adapter()
    await startWithDispatch(a, C2C_DISPATCH)
    mockInvoke.mockResolvedValue(httpResp(200, { id: "typing-ack" }))
    await a.setTyping!("qq-official:qq-1:UO", true)
    const [call] = httpCalls()
    expect(call.method).toBe("POST")
    expect(call.url).toBe("https://api.bot.qq.com/v2/users/UO/messages")
    const body = JSON.parse(call.body!) as Record<string, unknown>
    expect(body).toMatchObject({
      msg_type: 6,
      input_notify: { input_type: 1, input_second: 60 },
      msg_id: "in-1",
    })
    expect(typeof body.msg_seq).toBe("number")
    // The indicator consumed one passive slot of the inbound msg_id …
    expect(qqPassiveReplyCount("in-1")).toBe(1)
    // … with a seq that cannot collide with a reply's idempotency-derived seq.
    expect(body.msg_seq).not.toBe(qqPassiveMsgSeq("k"))
    await a.stop()
  })

  it("is a no-op for on=false, unknown conversations and non-c2c scenes", async () => {
    const a = adapter()
    await startWithDispatch(a, {
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: { id: "g-1", content: "hi", group_openid: "GO" },
    })
    await a.setTyping!("qq-official:qq-1:GO", true)
    await a.setTyping!("qq-official:qq-1:UO", true)
    await a.setTyping!("qq-official:qq-1:UO", false)
    expect(httpCalls()).toHaveLength(0)
    await a.stop()
  })

  it("reserves the fourth C2C slot for the final reply and respects expiry", async () => {
    const a = adapter()
    await startWithDispatch(a, C2C_DISPATCH)
    mockInvoke.mockResolvedValue(httpResp(200, {}))
    for (let i = 0; i < 6; i++) await a.setTyping!("qq-official:qq-1:UO", true)
    // Slots 1..3 fired; the fourth slot is reserved for the real reply.
    expect(httpCalls()).toHaveLength(3)
    expect(qqPassiveReplyCount("in-1")).toBe(3)
    mockInvoke.mockResolvedValue(httpResp(200, { id: "final" }))
    expect(
      await a.send(
        sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene: "c2c",
            sceneId: "UO",
            msgId: "in-1",
          },
        })
      )
    ).toMatchObject({ ok: true, platformMessageId: "c2c:UO:final" })
    expect(qqPassiveReplyCount("in-1")).toBe(4)

    // Fresh adapter, expired window → no-op.
    __resetQQMsgSeqForTesting()
    mockInvoke.mockReset()
    mockStartGateway.mockReset()
    const b = adapter()
    const now = Date.now()
    const dateSpy = jest.spyOn(Date, "now").mockReturnValue(now)
    await startWithDispatch(b, C2C_DISPATCH)
    dateSpy.mockReturnValue(now + 61 * 60_000)
    await b.setTyping!("qq-official:qq-1:UO", true)
    expect(httpCalls()).toHaveLength(0)
    dateSpy.mockRestore()
    await a.stop()
    await b.stop()
  })
})

describe("createQQOfficialAdapter — credentials", () => {
  it("refreshCredentials() evicts the injected token cache", async () => {
    const clearTokenCache = jest.fn()
    await adapter({ clearTokenCache }).refreshCredentials!()
    expect(clearTokenCache).toHaveBeenCalledTimes(1)
    // Without an injected evictor it is a harmless no-op.
    await expect(adapter().refreshCredentials!()).resolves.toBeUndefined()
  })

  it("wires clearTokenCache into the gateway's onAuthInvalid", async () => {
    const clearTokenCache = jest.fn()
    mockStartGateway.mockReturnValue({
      selfId: "",
      dispatches: fakeDispatches(() => new Promise(() => {})),
    })
    const a = adapter({ clearTokenCache })
    await a.start(fakeCtx())
    const gatewayOpts = mockStartGateway.mock.calls[0][0] as { onAuthInvalid?: () => unknown }
    expect(typeof gatewayOpts.onAuthInvalid).toBe("function")
    await gatewayOpts.onAuthInvalid!()
    expect(clearTokenCache).toHaveBeenCalledTimes(1)
    await a.stop()
  })

  it("declares delete / typing / send.reaction and no edit or history", () => {
    const a = adapter()
    expect(a.meta.capabilities).toEqual(
      expect.arrayContaining(["delete", "typing", "send.reaction"])
    )
    expect(a.meta.capabilities).not.toContain("edit")
    expect(a.meta.capabilities).not.toContain("history.fetch")
    expect(a.edit).toBeUndefined()
    expect(a.fetchHistory).toBeUndefined()
  })
})

describe("createQQOfficialAdapter — health reason", () => {
  it("tries a message the bus could not take again, then goes on with the next (C09)", async () => {
    jest.useFakeTimers()
    const a = adapter()
    try {
      const queue = [
        { ...C2C_DISPATCH, s: 11 },
        { ...C2C_DISPATCH, s: 12, d: { ...C2C_DISPATCH.d, id: "in-2", content: "again" } },
      ]
      const ackSequence = jest.fn()
      mockStartGateway.mockReturnValue({
        selfId: "bot",
        ackSequence,
        dispatches: fakeDispatches(async () =>
          queue.length ? { done: false, value: queue.shift() } : new Promise(() => {})
        ),
      })
      const ctx = fakeCtx()
      const taken: string[] = []
      jest
        .mocked(ctx.emit)
        .mockRejectedValueOnce(new Error("storage unavailable"))
        .mockImplementation(async (event) => void taken.push(event.plainText))
      await a.start(ctx)
      const { onHealth } = mockStartGateway.mock.calls[0][0] as {
        onHealth: (health: { state: string }) => void
      }
      onHealth({ state: "running" })
      await jest.advanceTimersByTimeAsync(0)
      expect(a.health()).toMatchObject({ state: "degraded", reason: "inbound_acceptance_failed" })
      expect(ackSequence).not.toHaveBeenCalled()

      await jest.advanceTimersByTimeAsync(250)
      expect(taken).toEqual(["hi", "again"])
      expect(ackSequence.mock.calls).toEqual([[11], [12]])
      expect(a.health().state).toBe("running")
    } finally {
      await a.stop()
      jest.useRealTimers()
    }
  })

  it("marks degraded with a reason when the gateway loop throws", async () => {
    mockStartGateway.mockReturnValue({
      selfId: "",
      dispatches: fakeDispatches(() => Promise.reject(new Error("gateway blew up"))),
    })
    const a = adapter()
    await a.start(fakeCtx())
    await new Promise((r) => setTimeout(r, 0))
    expect(a.health().state).toBe("degraded")
    expect(a.health().reason).toContain("gateway blew up")
  })

  it("marks down with a reason when the gateway stream ends without stop()", async () => {
    mockStartGateway.mockReturnValue({
      selfId: "",
      dispatches: fakeDispatches(() => Promise.resolve({ done: true, value: undefined })),
    })
    const a = adapter()
    await a.start(fakeCtx())
    await new Promise((r) => setTimeout(r, 0))
    expect(a.health().state).toBe("down")
    expect(a.health().reason).toContain("ended unexpectedly")
  })

  it("clears the reason on a clean stop() and on a later successful send", async () => {
    mockStartGateway.mockReturnValue({
      selfId: "",
      dispatches: fakeDispatches(() => new Promise(() => {})),
    })
    const a = adapter()
    await a.start(fakeCtx())
    mockStartGateway.mock.calls[0][0].onHealth({ state: "running" })
    expect(a.health().state).toBe("running")

    mockInvoke.mockResolvedValue(httpResp(401, { message: "rotated" }))
    await a.send(sendReq())
    expect(a.health().reason).toBeDefined()

    mockInvoke.mockResolvedValue(httpResp(200, { id: "ok-1" }))
    await a.send(sendReq())
    expect(a.health().reason).toBeUndefined()

    await a.stop()
    expect(a.health()).toMatchObject({ state: "down" })
    expect(a.health().reason).toBeUndefined()
  })
})

it("propagates all QQ text alternatives across native media parts", async () => {
  mockInvoke
    .mockResolvedValueOnce(httpResp(200, { file_info: "uploaded" }))
    .mockResolvedValueOnce(httpResp(200, { id: "sent1" }))
    .mockResolvedValueOnce(httpResp(200, { id: "sent2" }))
  const result = await adapter().send(
    sendReq({
      segments: [
        { type: "mention", userId: "u", displayName: "Alice" },
        { type: "image", url: "https://example.com/a.jpg" },
        { type: "reply", messageId: "prior", snippet: "context" },
        { type: "poll", question: "Pick", options: ["A", "B"] },
        { type: "location", lat: 1, lon: 2, name: "Office" },
      ],
    })
  )
  expect(result).toMatchObject({
    ok: true,
    downgrades: [
      { from: "mention", to: "text" },
      { from: "reply", to: "text" },
      { from: "poll", to: "text" },
      { from: "location", to: "text" },
    ],
  })
  const calls = httpCalls()
  expect(JSON.parse(calls[1].body!)).toMatchObject({
    msg_type: 7,
    content: "@Alice",
    media: { file_info: "uploaded" },
  })
  expect(JSON.parse(calls[2].body!).content).toContain("Office")
})
it("rejects a trailing QQ opaque card before any upload or send", async () => {
  const result = await adapter().send(
    sendReq({
      segments: [
        { type: "image", url: "https://example.com/a.jpg" },
        { type: "card", card: { kind: "custom", payload: { title: "x" } } },
      ],
    })
  )
  expect(result).toMatchObject({ ok: false, error: { code: "validation", retryable: false } })
  expect(httpCalls()).toEqual([])
  expect(qqPassiveReplyCount("m1")).toBe(0)
})

const keyboardSurface = {
  type: "a2ui" as const,
  surfaceId: "qq-controls",
  plainTextMirror: "Choose [Approve]",
  content: {
    rootId: "root",
    dataModel: {},
    components: {
      root: { component: "Column", children: ["body", "approve"] },
      body: { component: "Text", text: "Choose" },
      approve: { component: "Button", text: "Approve", action: "approve" },
    },
  },
}

function welcomeSegment(commands = false, surfaceId = "welcome:qq-test") {
  return buildA2UISegment(
    surfaceId,
    buildHelpSurface({
      surfaceId,
      mode: "welcome",
      displayName: "Private adapter name",
      welcomeText: "你好，直接描述任务即可。",
      quickCommands: commands
        ? [
            {
              triggerKey: "tasks",
              label: "查看待办",
              action: { type: "prompt", value: "列出待办" },
            },
          ]
        : [],
    })
  )
}

it.each([
  ["group", false],
  ["group", true],
  ["c2c", false],
  ["c2c", true],
] as const)(
  "delivers the composed %s welcome with Markdown and confirmed bindings (%s)",
  async (scene, commands) => {
    mockInvoke.mockResolvedValue(httpResp(200, { id: "welcome-message" }))
    const result = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "trigger",
        },
        segments: [welcomeSegment(commands)],
      })
    )
    expect(result).toMatchObject({ ok: true, platformMessageId: `${scene}:target:welcome-message` })
    expect(httpCalls()).toHaveLength(1)
    const body = JSON.parse(httpCalls()[0]!.body!)
    expect(body).toMatchObject({
      msg_type: 2,
      msg_id: "trigger",
      markdown: { content: expect.stringContaining("## 👋 开始一个新任务") },
    })
    expect(body.markdown.content).toContain("\n\n你好，直接描述任务即可。\n\n**快捷指令**")
    expect(body).not.toHaveProperty("content")
    expect(body.markdown.content).not.toContain("Private adapter name")
    const bindings = await getDb().connectorCallbackBindings.toArray()
    expect(bindings).toHaveLength(commands ? 1 : 0)
    if (commands) {
      expect(body.markdown.content).not.toContain("查看待办")
      expect(bindings[0]).toMatchObject({
        kind: "help_quick_command",
        conversationKey: "qq-official:qq-1:target",
        payload: {
          action: { type: "prompt", value: "列出待办" },
          qqKeyboard: { messageId: "welcome-message", scene, sceneId: "target" },
        },
      })
    }
  }
)

it("does not authorize welcome buttons after an uncertain provider result", async () => {
  mockInvoke.mockRejectedValue(new Error("Connection lost after POST"))
  const result = await adapter().send(sendReq({ segments: [welcomeSegment(true)] }))
  expect(result.ok).toBe(false)
  expect(httpCalls()).toHaveLength(1)
  expect(await getDb().connectorCallbackBindings.count()).toBe(0)
})

it.each(["group", "c2c"] as const)(
  "round-trips shared %s welcome commands once and keeps a fresh card clickable",
  async (scene) => {
    const { createAdapterInstance } = await import("@/lib/db/adapter-instances")
    const row = await createAdapterInstance({
      type: "qq-official",
      displayName: "Command test",
      enabled: true,
      transportMode: "gateway",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      mediaModelPolicy: "local_extract_only",
      defaultMode: "auto",
      welcomeCardEnabled: false,
      trigger: {
        rules: [{ kind: "private-default" }, { kind: "self-mention" }],
        blockers: [],
        storeUnmatchedInDraftMode: false,
      },
    })
    const a = adapter({ id: row.id }),
      bus = getBus(),
      routeHandler = jest.fn()
    bus.registerAdapter(a)
    bus.routeHandler = routeHandler
    mockInvoke.mockResolvedValue(httpResp(200, { id: "command-card" }))
    const tokens: string[] = []
    try {
      for (const ordinal of [0, 1]) {
        expect(
          (
            await a.send(
              sendReq({
                conversationRef: {
                  platform: "qq-official",
                  adapterId: row.id,
                  scene,
                  sceneId: "target",
                  msgId: `source-${ordinal}`,
                },
                segments: [welcomeSegment(true, `welcome:command-${ordinal}`)],
                metadata: { idempotencyKey: `command-${ordinal}` },
              })
            )
          ).ok
        ).toBe(true)
        const button = JSON.parse(httpCalls().at(-1)!.body!).keyboard.content.rows[0].buttons[0]
        tokens.push(button.action.data)
        const callback = await resolveQQInteraction(row.id, "bot", {
          id: `press-${ordinal}`,
          scene,
          sceneId: "target",
          actorId: scene === "c2c" ? "target" : "member",
          buttonData: button.action.data,
          buttonId: button.id,
          messageId: "command-card",
          timestamp: Date.now(),
        })
        expect(callback).not.toBeNull()
        await bus.dispatchConnectorCallback(callback!)
        await bus.dispatchConnectorCallback(callback!)
        await bus.flushInboundTurns()
        expect(routeHandler).toHaveBeenCalledTimes(ordinal + 1)
      }
      expect(new Set(tokens).size).toBe(2)
      expect(routeHandler.mock.calls.every(([event]) => event.plainText === "列出待办")).toBe(true)
      expect(
        routeHandler.mock.calls.every(
          ([event]) =>
            event.conversationRef.scene === scene && event.conversationRef.sceneId === "target"
        )
      ).toBe(true)
    } finally {
      await a.stop()
    }
  }
)

it.each(["multipart", "image-text", "stream-final"] as const)(
  "keeps real QQ %s uncertainty non-replayable across an outbound runner restart",
  async (kind) => {
    const a = adapter()
    let posts = 0
    mockInvoke.mockImplementation(async (command: string) => {
      if (command !== "connectors_http_request") return undefined
      if (++posts === 1) return httpResp(200, { id: "known-first-part" })
      throw new Error("Synthetic connection loss after POST")
    })
    const request = sendReq({
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq-1",
        scene: "c2c",
        sceneId: "target",
        msgId: "trigger",
        receivedAt: Date.now(),
      },
      metadata: { idempotencyKey: `unknown-${kind}`, streamKey: "complex-turn" },
      segments:
        kind === "image-text"
          ? [
              {
                type: "card",
                card: {
                  kind: "image-text",
                  payload: {
                    title: "Report",
                    description: "Summary",
                    url: "https://example.org/report",
                    imageUrl: "https://example.org/report.png",
                  },
                },
              },
              { type: "markdown", md: "After card" },
            ]
          : kind === "multipart"
            ? [{ type: "markdown", md: "Part one" }, keyboardSurface]
            : [{ type: "markdown", md: "Partial complete" }],
    })
    if (kind === "stream-final")
      await a.streamReply!({
        conversationRef: request.conversationRef,
        streamKey: "complex-turn",
        text: "Partial",
      })
    const { getConnectorDeliveryGateway } = await import("@/lib/connectors/delivery-gateway")
    const { startOutboundRunner } = await import("@/lib/connectors/outbound-runner")
    const { waitForOutboundTerminal } = await import("@/lib/db/outbound-jobs")
    const job = await getConnectorDeliveryGateway().enqueue({
      personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
      adapterId: a.id,
      conversationKey: "qq-official:qq-1:target",
      request,
      source: "manual",
    })
    const controller = new AbortController()
    const running = startOutboundRunner({
      adapters: new Map([[a.id, a]]),
      signal: controller.signal,
      pollIntervalMs: 10,
    })
    try {
      expect(await waitForOutboundTerminal(job.id, 3000)).toMatchObject({
        status: "delivery_unknown",
        lastErrorCode: "delivery_unknown",
      })
    } finally {
      controller.abort()
      await running
      await a.stop()
    }
    const beforeRestart = httpCalls().length
    expect(beforeRestart).toBe(2)
    expect(await getDb().connectorCallbackBindings.count()).toBe(0)
    if (kind !== "stream-final")
      expect(
        await wasDeliveredByUs("qq-1", "qq-official:qq-1:target", "c2c:target:known-first-part")
      ).toBe(true)
    else
      expect(
        (await getDb().inboundLedger.where("namespace").equals("qq-stream").first())?.qqStream
      ).toMatchObject({ messageId: "known-first-part", phase: "uncertain" })
    const restored = adapter()
    const restartedController = new AbortController()
    let observations = 0
    await startOutboundRunner({
      adapters: new Map([[restored.id, restored]]),
      signal: restartedController.signal,
      pollIntervalMs: 10,
      onSchedulerState: () => {
        if (++observations >= 3) restartedController.abort()
      },
    })
    expect(observations).toBeGreaterThanOrEqual(3)
    expect(httpCalls()).toHaveLength(beforeRestart)
    expect(await getDb().outboundQueue.get(job.id)).toMatchObject({ status: "delivery_unknown" })
    await restored.stop()
  }
)

it.each(["group", "c2c"] as const)(
  "sends %s A2UI buttons as native keyboard content",
  async (scene) => {
    mockInvoke.mockResolvedValue(httpResp(200, { id: "keyboard-message" }))
    const result = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "trigger",
        },
        segments: [keyboardSurface],
      })
    )
    expect(result.ok).toBe(true)
    const payload = JSON.parse(httpCalls()[0]!.body!)
    expect(payload.keyboard.content.rows[0].buttons[0]).toMatchObject({
      render_data: { label: "Approve" },
      action: { type: 1, permission: { type: 2 } },
    })
    expect(payload.keyboard.content.rows[0].buttons[0].action.data).toMatch(/^qqkb:/)
    expect(payload.msg_id).toBe("trigger")
  }
)

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 2))
  }
  expect(predicate()).toBe(true)
}

it.each(["group", "c2c"] as const)(
  "round-trips %s native buttons through the real callback bus and acknowledges before work finishes",
  async (scene) => {
    mockInvoke.mockImplementation(async (command: string, args: { req?: { method?: string } }) => {
      if (command === "connectors_http_request")
        return args.req?.method === "PUT"
          ? httpResp(204, "")
          : httpResp(200, { id: "sent-keyboard" })
      return undefined
    })
    const a = adapter()
    await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene,
          sceneId: "target",
          msgId: "trigger",
        },
        segments: [keyboardSurface],
      })
    )
    const buttonData = JSON.parse(httpCalls()[0]!.body!).keyboard.content.rows[0].buttons[0].action
      .data
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const handler = jest.fn(async () => pending)
    getBus().callbackHandler = handler
    const ctx = fakeCtx()
    const dispatch = {
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        id: "press-one",
        type: 11,
        scene,
        chat_type: scene === "group" ? 1 : 2,
        group_openid: scene === "group" ? "target" : undefined,
        group_member_openid: scene === "group" ? "owner" : undefined,
        user_openid: scene === "c2c" ? "target" : undefined,
        timestamp: new Date().toISOString(),
        data: { type: 11, resolved: { button_data: buttonData, button_id: "b0" } },
      },
    }
    let sequence = 0
    mockStartGateway.mockReturnValue({
      selfId: "bot",
      dispatches: fakeDispatches(() =>
        sequence++ < 2 ? Promise.resolve({ done: false, value: dispatch }) : new Promise(() => {})
      ),
    })
    await a.start(ctx)
    try {
      await until(() => httpCalls().some((call) => call.method === "PUT"))
      expect(handler).toHaveBeenCalledTimes(1)
      expect(ctx.emit).not.toHaveBeenCalled()
      const ack = httpCalls().filter((call) => call.method === "PUT")
      expect(ack).toHaveLength(1)
      expect(ack[0]!.url).toMatch(/interactions\/press-one$/)
      expect(JSON.parse(ack[0]!.body!)).toEqual({ code: 0 })
      const event = (handler.mock.calls as unknown[][])[0]![0] as {
        deliveryTarget: { conversationRef: unknown }
      }
      expect(event.deliveryTarget.conversationRef).toMatchObject({
        scene,
        sceneId: "target",
        eventId: "press-one",
      })
      expect(
        (await getDb().connectorConversationStates.get("qq-official:qq-1:target"))?.deliveryTarget
          ?.conversationRef.eventId
      ).toBe("press-one")
    } finally {
      finish()
      await a.stop()
      await new Promise((r) => setTimeout(r, 5))
    }
  }
)

it("refuses blocked callback chats before bus dispatch and returns denied acknowledgement", async () => {
  mockInvoke.mockResolvedValue(httpResp(200, { id: "sent-keyboard" }))
  const a = adapter()
  await a.send(sendReq({ segments: [keyboardSurface] }))
  const buttonData = JSON.parse(httpCalls()[0]!.body!).keyboard.content.rows[0].buttons[0].action
    .data
  const handler = jest.fn(async () => undefined)
  getBus().callbackHandler = handler
  jest.mocked(gateInboundEvent).mockResolvedValue(false)
  await startWithDispatch(a, {
    op: 0,
    t: "INTERACTION_CREATE",
    d: {
      id: "blocked",
      type: 11,
      scene: "group",
      group_openid: "GO",
      group_member_openid: "user",
      timestamp: new Date().toISOString(),
      data: { type: 11, resolved: { button_data: buttonData } },
    },
  })
  try {
    await until(() => httpCalls().some((call) => call.method === "PUT"))
    expect(handler).not.toHaveBeenCalled()
    expect(JSON.parse(httpCalls().find((call) => call.method === "PUT")!.body!)).toEqual({
      code: 4,
    })
  } finally {
    await a.stop()
  }
})

it("creates no callback receipt for an unconfirmed native keyboard send", async () => {
  mockInvoke.mockResolvedValue(httpResp(202, { id: "pending" }))
  const result = await adapter().send(sendReq({ segments: [keyboardSurface] }))
  expect(result.ok).toBe(false)
  expect(await getDb().connectorCallbackBindings.count()).toBe(0)
})

it("retries the same interaction after a transient bus failure without acknowledging twice", async () => {
  mockInvoke.mockResolvedValue(httpResp(200, { id: "sent" }))
  const a = adapter()
  await a.send(sendReq({ segments: [keyboardSurface] }))
  const token = JSON.parse(httpCalls()[0]!.body!).keyboard.content.rows[0].buttons[0].action.data
  const dispatch = {
    op: 0,
    t: "INTERACTION_CREATE",
    d: {
      id: "retry-press",
      type: 11,
      scene: "group",
      group_openid: "GO",
      group_member_openid: "user",
      timestamp: new Date().toISOString(),
      data: { type: 11, resolved: { button_data: token } },
    },
  }
  let nextDelivery!: (value: IteratorResult<unknown>) => void
  let initial = true
  mockStartGateway.mockReturnValue({
    selfId: "bot",
    dispatches: fakeDispatches(() => {
      if (initial) {
        initial = false
        return Promise.resolve({ done: false, value: dispatch })
      }
      return new Promise((resolve) => {
        nextDelivery = resolve
      })
    }),
  })
  const bus = getBus()
  const spy = jest
    .spyOn(bus, "dispatchConnectorCallback")
    .mockImplementationOnce(async (_event, options) => {
      options?.onDecision?.({ status: "failed" })
      return "retry"
    })
    .mockImplementationOnce(async (_event, options) => {
      options?.onDecision?.({ status: "accepted", kind: "generic" })
      return "terminal"
    })
  try {
    await a.start(fakeCtx())
    await until(
      () => spy.mock.calls.length === 1 && httpCalls().some((call) => call.method === "PUT")
    )
    await new Promise((r) => setTimeout(r, 5))
    nextDelivery({ done: false, value: dispatch })
    await until(() => spy.mock.calls.length === 2)
    expect(httpCalls().filter((call) => call.method === "PUT")).toHaveLength(1)
  } finally {
    await a.stop()
    spy.mockRestore()
  }
})

it.each(["group", "c2c"] as const)(
  "preserves %s Markdown, keyboard, media, quote and aggregate passive preflight",
  async (scene) => {
    let sequence = 0
    mockInvoke.mockImplementation(async (_command: string, args: { req: { url: string } }) =>
      args.req.url.endsWith("/files")
        ? httpResp(200, { file_info: "uploaded" })
        : httpResp(200, { id: `part-${++sequence}` })
    )
    const a = adapter()
    const input = sendReq({
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq-1",
        scene,
        sceneId: "target",
        msgId: "trigger",
        qqMsgIndex: "REFIDX_current==",
        receivedAt: Date.now(),
      },
      replyTo: { messageId: "trigger" },
      segments: [
        { type: "markdown", md: "**Before**" },
        keyboardSurface,
        { type: "image", url: "https://cdn.example.org/image.png" },
        { type: "text", text: "after" },
      ],
    })
    expect((await a.send(input)).ok).toBe(true)
    const sends = httpCalls()
      .filter((call) => call.url.endsWith("/messages"))
      .map((call) => JSON.parse(call.body!))
    expect(sends.map((call) => call.msg_type)).toEqual([2, 2, 7, 0])
    expect(sends[1]!.markdown).toEqual({ content: "Choose" })
    expect(sends[1]).not.toHaveProperty("content")
    expect(sends[1]!.keyboard).toBeDefined()
    expect(sends[0]!.keyboard).toBeUndefined()
    expect(sends[2]!.media).toEqual({ file_info: "uploaded" })
    for (const call of sends)
      expect(call.message_reference).toEqual({ message_id: "REFIDX_current==" })
    const priorCalls = httpCalls().length
    const refused = await a.send({ ...input, metadata: { idempotencyKey: "over-cap" } })
    expect(refused.ok).toBe(false)
    expect(httpCalls()).toHaveLength(priorCalls)
  }
)

it("keeps transient authored-binding storage failures retryable without a native call or consumed slot", async () => {
  await recordCallbackBinding({
    adapterId: "qq-1",
    actionId: "wfapp:storage-test",
    kind: "wf_approve",
    surfaceId: "qq-controls",
    componentId: "approve",
    conversationKey: "qq-official:qq-1:GO",
  })
  const content = {
    ...keyboardSurface.content,
    components: {
      ...keyboardSurface.content.components,
      approve: { ...keyboardSurface.content.components.approve, value: "wfapp:storage-test" },
    },
  }
  const input = sendReq({ segments: [{ ...keyboardSurface, content }] })
  const a = adapter()
  const where = jest
    .spyOn(getDb().connectorCallbackBindings, "where")
    .mockImplementationOnce(() => {
      throw new Error("temporary storage read failure")
    })
  try {
    const failed = await a.send(input)
    expect(failed).toMatchObject({ ok: false, error: { retryable: true } })
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(qqPassiveReplyCount("m1")).toBe(0)
  } finally {
    where.mockRestore()
  }
  mockInvoke.mockResolvedValue(httpResp(200, { id: "recovered" }))
  expect((await a.send(input)).ok).toBe(true)
})

it("retains the confirmed platform ID if the keyboard receipt write fails", async () => {
  mockInvoke.mockResolvedValue(httpResp(200, { id: "confirmed-keyboard" }))
  const write = jest
    .spyOn(getDb().connectorCallbackBindings, "bulkPut")
    .mockRejectedValueOnce(new Error("temporary receipt write failure"))
  try {
    const result = await adapter().send(sendReq({ segments: [keyboardSurface] }))
    expect(result).toMatchObject({
      ok: false,
      platformMessageId: "group:GO:confirmed-keyboard",
      error: { code: "reconciliation_required", retryable: false },
    })
    expect(httpCalls()).toHaveLength(1)
  } finally {
    write.mockRestore()
  }
})

it.each([
  ["message", 1000],
  ["interaction", 1000],
  ["message", 0],
  ["interaction", 0],
  ["message", 1],
] as const)(
  "streams a native C2C %s reply with reported length %s and completes the same message through send",
  async (source, remaining) => {
    mockInvoke.mockResolvedValue(
      httpResp(200, {
        id: "server-stream",
        remain_msg_len: remaining,
        ext_info: { ref_idx: "REFIDX_stream==" },
      })
    )
    const a = adapter()
    const conversationRef = {
      platform: "qq-official" as const,
      adapterId: "qq-1",
      scene: "c2c",
      sceneId: "target",
      receivedAt: Date.now(),
      ...(source === "message" ? { msgId: "source" } : { eventId: "source" }),
    }
    expect(typeof a.streamReply).toBe("function")
    await a.streamReply!({ conversationRef, streamKey: "turn-one", text: "Hello" })
    const result = await a.send(
      sendReq({
        conversationRef,
        metadata: { idempotencyKey: "final-one", streamKey: "turn-one" },
        segments: [{ type: "markdown", md: "Hello world" }],
      })
    )
    expect(result).toMatchObject({ ok: true, platformMessageId: "c2c:target:server-stream" })
    const calls = httpCalls()
    expect(calls).toHaveLength(2)
    expect(calls.every((call) => call.url.endsWith("/v2/users/target/stream_messages"))).toBe(true)
    const frames = calls.map((call) => JSON.parse(call.body!))
    expect(frames.map((frame) => frame.index)).toEqual([0, 1])
    expect(frames.map((frame) => frame.input_state)).toEqual([1, 10])
    expect(frames[1]).toMatchObject({
      input_mode: "replace",
      content_raw: "Hello world",
      stream_msg_id: "server-stream",
      msg_seq: frames[0].msg_seq,
    })
    expect(frames[0]).toHaveProperty(source === "message" ? "msg_id" : "event_id", "source")
    expect(frames[0]).not.toHaveProperty(source === "message" ? "event_id" : "msg_id")
    expect(qqPassiveReplyCount(source === "message" ? "source" : "event:source")).toBe(1)
  }
)

describe("native C2C stream adapter lifecycle regressions", () => {
  const captured = () => ({
    platform: "qq-official" as const,
    adapterId: "qq-1",
    scene: "c2c",
    sceneId: "target",
    msgId: "lifecycle-source",
    receivedAt: Date.now(),
  })
  const finalFor = (conversationRef: ReturnType<typeof captured>) =>
    sendReq({
      conversationRef,
      metadata: { idempotencyKey: "lifecycle-final", streamKey: "lifecycle-turn" },
      segments: [{ type: "markdown", md: "Hello world" }],
    })

  it.each([200, 429])(
    "cancels an in-flight ACK and retains the tombstone after close HTTP %s",
    async (closeStatus) => {
      let entered!: () => void, release!: () => void
      const atHttp = new Promise<void>((resolve) => {
        entered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const a = adapter(),
        conversationRef = captured()
      mockInvoke
        .mockImplementationOnce(async () => {
          entered()
          await gate
          return httpResp(200, { id: "cancelled-server" })
        })
        .mockResolvedValue(httpResp(closeStatus, { id: "cancelled-server" }))
      const partial = { conversationRef, streamKey: "lifecycle-turn", text: "Hello" }
      const preview = a.streamReply!(partial)
      try {
        await atHttp
        const cancelling = a.cancelStreamReply!(partial)
        const outcome = cancelling.then(
          () => null,
          (error: unknown) => error
        )
        release()
        await preview
        if (closeStatus === 429) expect(await outcome).toBeInstanceOf(Error)
        else expect(await outcome).toBeNull()
        await a.streamReply!({ ...partial, text: "Hello unsafe late content" })
        expect(await a.send(finalFor(conversationRef))).toMatchObject({
          ok: false,
          error: { code: "validation" },
        })
        await a.stop()
        expect(await adapter().send(finalFor(conversationRef))).toMatchObject({
          ok: false,
          error: { code: "validation" },
        })
        const frames = httpCalls().map((call) => JSON.parse(call.body!))
        expect(frames).toHaveLength(2)
        expect(frames.map((frame) => [frame.index, frame.input_state])).toEqual([
          [0, 1],
          [1, 10],
        ])
        expect(frames[1]).toMatchObject({
          stream_msg_id: "cancelled-server",
          content_raw: "Hello",
          msg_seq: frames[0].msg_seq,
        })
        expect(httpCalls().every((call) => call.url.endsWith("/stream_messages"))).toBe(true)
        expect(
          (await getDb().inboundLedger.where("namespace").equals("qq-stream").first())?.qqStream
            ?.phase
        ).toBe("cancelled")
        expect(qqPassiveReplyCount("lifecycle-source")).toBe(1)
      } finally {
        release()
        await a.stop()
      }
    }
  )

  it("continues the same acknowledged stream after adapter stop/start and replays final locally", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { id: "restarted-server" }))
    const a = adapter(),
      conversationRef = captured()
    await a.streamReply!({ conversationRef, streamKey: "lifecycle-turn", text: "Hello" })
    await a.stop()
    await expect(
      a.streamReply!({ conversationRef, streamKey: "lifecycle-turn", text: "Hello stale" })
    ).rejects.toThrow(/unavailable/)
    expect(httpCalls()).toHaveLength(1)
    await startWithDispatch(a, C2C_DISPATCH)
    try {
      expect(await a.send(finalFor(conversationRef))).toMatchObject({
        ok: true,
        platformMessageId: "c2c:target:restarted-server",
      })
      await a.stop()
      expect(await adapter().send(finalFor(conversationRef))).toMatchObject({
        ok: true,
        platformMessageId: "c2c:target:restarted-server",
      })
      const frames = httpCalls().map((call) => JSON.parse(call.body!))
      expect(frames).toHaveLength(2)
      expect(frames[1]).toMatchObject({
        index: 1,
        input_state: 10,
        stream_msg_id: "restarted-server",
        msg_seq: frames[0].msg_seq,
      })
      expect(qqPassiveReplyCount("lifecycle-source")).toBe(1)
    } finally {
      await a.stop()
    }
  })

  it.each(["pending", "missing-id", "changed-id", "timeout"])(
    "does not resend an ambiguous %s final through a rebuilt adapter",
    async (fault) => {
      const a = adapter(),
        conversationRef = captured()
      mockInvoke.mockResolvedValueOnce(httpResp(200, { id: "known-server" }))
      await a.streamReply!({ conversationRef, streamKey: "lifecycle-turn", text: "Hello" })
      if (fault === "timeout") mockInvoke.mockRejectedValueOnce(new Error("ACK connection lost"))
      else
        mockInvoke.mockResolvedValueOnce(
          httpResp(fault === "pending" ? 202 : 200, {
            ...(fault === "missing-id"
              ? {}
              : { id: fault === "changed-id" ? "different-server" : "known-server" }),
          })
        )
      try {
        const request = finalFor(conversationRef)
        expect(await a.send(request)).toMatchObject({
          ok: false,
          error: { code: "reconciliation_required", retryable: false },
        })
        await a.stop()
        expect(await adapter().send(request)).toMatchObject({
          ok: false,
          error: { code: "reconciliation_required", retryable: false },
        })
        const calls = httpCalls()
        expect(calls).toHaveLength(2)
        expect(calls.every((call) => call.url.endsWith("/stream_messages"))).toBe(true)
        expect(JSON.parse(calls[1].body!)).toMatchObject({
          stream_msg_id: "known-server",
          index: 1,
          input_state: 10,
        })
        expect(
          (await getDb().inboundLedger.where("namespace").equals("qq-stream").first())?.qqStream
        ).toMatchObject({ phase: "uncertain", messageId: "known-server" })
        expect(qqPassiveReplyCount("lifecycle-source")).toBe(1)
      } finally {
        await a.stop()
      }
    }
  )
})

it.each([
  ["mp3", "audio/mpeg"],
  ["aac", "audio/aac"],
  ["m4a", "audio/mp4"],
  ["m4a_tail", "audio/x-m4a"],
] as const)(
  "turns buffered %s TTS into real SILK, queues bytes and retries C2C without resynthesis",
  async (format, mimeType) => {
    const { synthesizeConnectorVoice } = await import("@/lib/connectors/voice")
    const { transcodeAudio } = await import("@/lib/audio/transcode")
    const { ttsOrchestrator } = await import("@/lib/tts/tts-orchestrator")
    const { ConnectorDeliveryGateway } = await import("@/lib/connectors/delivery-gateway")
    const { enqueueOutbound } = await import("@/lib/db/outbound-jobs")
    const { execFileSync } = await import("node:child_process")
    const fixtures = await import("@/lib/audio/test-audio.json")
    const synthesize = jest.spyOn(ttsOrchestrator, "synthesize").mockResolvedValue({
      success: true,
      audioData: new Uint8Array(Buffer.from(fixtures[format], "base64")).buffer,
      mimeType,
      provider: "openai",
      billedCharacters: 5,
      spokenText: "Hello",
    })
    jest.mocked(transcodeAudio).mockImplementation(async (request) => {
      const script = `const {transcodeAudioBytes}=require("./lib/audio/transcode-core.ts");let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",async()=>{const x=JSON.parse(s);x.bytes=new Uint8Array(Buffer.from(x.bytes,"base64"));const r=await transcodeAudioBytes(x);console.log(JSON.stringify({...r,bytes:Buffer.from(r.bytes).toString("base64")}))})`
      const result = JSON.parse(
        execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
          input: JSON.stringify({
            ...request,
            bytes: Buffer.from(request.bytes).toString("base64"),
          }),
          timeout: 15000,
        }).toString()
      )
      return { ...result, bytes: new Uint8Array(Buffer.from(result.bytes, "base64")) }
    })
    try {
      const a = adapter(),
        conversationRef = {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "c2c",
          sceneId: "target",
          msgId: "voice-trigger",
        }
      const voice = await synthesizeConnectorVoice({
        adapter: a,
        target: conversationRef,
        text: "Hello",
      })
      const gateway = new ConnectorDeliveryGateway({
        planDelivery: async () => ({
          action: "send",
          provenance: { mode: "enforce", plan: "allow" },
        }),
        persistOne: enqueueOutbound,
        recordReceipt: async () => {},
        appendAudit: async () => {},
      })
      const queued = await gateway.enqueueAuthorized({
        personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
        adapterId: a.id,
        conversationKey: "qq-official:qq-1:target",
        source: "skill",
        authorization: { kind: "human", actor: "connector-user" },
        request: { conversationRef, segments: [voice], metadata: { idempotencyKey: "tts-c2c" } },
      })
      expect(queued.kind).toBe("queued")
      if (queued.kind !== "queued") throw Error("Expected queued voice")
      const stored = await getDb().outboundQueue.get(queued.job.id)
      expect(stored?.request.segments).toEqual([voice])
      let uploads = 0
      mockInvoke.mockImplementation(
        async (command: string, args: { req: { sourceUrl?: string } }) => {
          if (command === "connectors_media_upload") {
            uploads++
            const bytes = Buffer.from(args.req.sourceUrl!.split(",")[1], "base64")
            expect([...bytes.subarray(0, 10)]).toEqual([2, 35, 33, 83, 73, 76, 75, 95, 86, 51])
            return JSON.stringify(
              httpResp(
                uploads === 1 ? 503 : 200,
                uploads === 1 ? { message: "busy" } : { file_info: "tts-silk" }
              )
            )
          }
          return httpResp(200, { id: "voice-sent" })
        }
      )
      expect((await a.send(stored!.request)).error?.retryable).toBe(true)
      expect((await a.send(stored!.request)).ok).toBe(true)
      expect(mockInvoke).toHaveBeenCalledWith("connectors_media_upload", {
        req: expect.objectContaining({
          uploadUrl: "https://api.bot.qq.com/v2/users/target/files",
          qq: { fileType: 3, fileName: "voice.silk" },
          sourceUrl: voice.url,
        }),
      })
      expect(JSON.parse(httpCalls()[0].body!)).toMatchObject({
        msg_type: 7,
        msg_id: "voice-trigger",
        media: { file_info: "tts-silk" },
      })
      expect(synthesize).toHaveBeenCalledTimes(1)
      expect(transcodeAudio).toHaveBeenCalledTimes(1)
    } finally {
      synthesize.mockRestore()
      jest.mocked(transcodeAudio).mockReset()
    }
  }
)

describe("QQ Official audit regressions (QQ-A02..A05, QQ-A11, QQ-07, QQ-11)", () => {
  it("classifies pre-send attachment upload 503 as retryable temporary_unavailable instead of delivery-unknown platform_5xx (QQ-A02)", async () => {
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "connectors_media_upload") {
        return JSON.stringify(httpResp(503, { message: "upload gateway busy" }))
      }
      return httpResp(200, { id: "sent" })
    })
    const res = await adapter().send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "group",
          sceneId: "GO",
          msgId: "upload-503-msg",
          receivedAt: Date.now(),
        },
        segments: [
          {
            type: "file",
            url: "data:application/pdf;base64,aGk=",
            name: "doc.pdf",
            mimeType: "application/pdf",
            sizeBytes: 2,
          },
        ],
      })
    )
    expect(res).toMatchObject({
      ok: false,
      error: { code: "temporary_unavailable", retryable: true },
    })
    expect(qqPassiveReplyCount("upload-503-msg", "qq-1")).toBe(0)
  })

  it("keeps stream open when accessToken fails before POST so final succeeds once credentials recover (QQ-A02)", async () => {
    const accessToken = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(new Error("token endpoint 503"))
      .mockResolvedValue("FRESH_TOKEN")
    mockInvoke.mockResolvedValue(httpResp(200, { id: "stream-recovered", remain_msg_len: 1000 }))
    const a = adapter({ accessToken })
    const ref = {
      platform: "qq-official" as const,
      adapterId: "qq-1",
      scene: "c2c",
      sceneId: "user",
      msgId: "stream-token-err",
      receivedAt: Date.now(),
    }
    await expect(
      a.streamReply!({ conversationRef: ref, streamKey: "tok-turn", text: "Draft" })
    ).rejects.toThrow(/token/i)
    expect(qqPassiveReplyCount("stream-token-err", "qq-1")).toBe(0)
    expect(
      await a.send({
        conversationRef: ref,
        segments: [{ type: "markdown", md: "Final answer" }],
        metadata: { idempotencyKey: "tok-final", streamKey: "tok-turn" },
      })
    ).toMatchObject({ ok: true, platformMessageId: "c2c:user:stream-recovered" })
  })

  it("only reserves the attempted part slot when part 0 of a 5-part reply is rejected (QQ-A03)", async () => {
    mockInvoke
      .mockResolvedValueOnce(httpResp(400, { err_code: 40034006, message: "content blocked" }))
      .mockResolvedValueOnce(httpResp(200, { id: "independent-ok" }))
    const a = adapter()
    const ref = {
      platform: "qq-official" as const,
      adapterId: "qq-1",
      scene: "group",
      sceneId: "GO",
      msgId: "five-part-msg",
      receivedAt: Date.now(),
    }
    const fivePart = {
      conversationRef: ref,
      segments: [
        { type: "markdown" as const, md: "**part 0**" },
        { type: "text" as const, text: "part 1" },
        { type: "markdown" as const, md: "**part 2**" },
        { type: "text" as const, text: "part 3" },
        { type: "markdown" as const, md: "**part 4**" },
      ],
      metadata: { idempotencyKey: "five-part-job" },
    }
    expect(await a.send(fivePart)).toMatchObject({ ok: false })
    expect(qqPassiveReplyCount("five-part-msg", "qq-1")).toBe(1)
    expect(
      await a.send({
        conversationRef: ref,
        segments: [{ type: "text", text: "fallback reply" }],
        metadata: { idempotencyKey: "independent-job" },
      })
    ).toMatchObject({ ok: true, platformMessageId: "group:GO:independent-ok" })
    expect(qqPassiveReplyCount("five-part-msg", "qq-1")).toBe(2)
  })

  it("persists passive reply quota across adapter restarts while isolating separate bots (QQ-A04)", async () => {
    mockInvoke.mockResolvedValue(httpResp(200, { id: "ok" }))
    const makeRef = (adapterId: string) => ({
      platform: "qq-official" as const,
      adapterId,
      scene: "group",
      sceneId: "GO",
      msgId: "durable-shared-msg",
      receivedAt: Date.now(),
    })
    const botA1 = adapter({ id: "bot-a" })
    for (let i = 0; i < 5; i++) {
      expect(
        (
          await botA1.send({
            conversationRef: makeRef("bot-a"),
            segments: [{ type: "text", text: `r${i}` }],
            metadata: { idempotencyKey: `a-${i}` },
          })
        ).ok
      ).toBe(true)
    }
    // Simulate process restart (memory cleared, Dexie preserved).
    __resetQQMsgSeqForTesting()
    const botA2 = adapter({ id: "bot-a" })
    expect(
      await botA2.send({
        conversationRef: makeRef("bot-a"),
        segments: [{ type: "text", text: "6th" }],
        metadata: { idempotencyKey: "a-5" },
      })
    ).toMatchObject({ ok: false, error: { code: "validation" } })

    // Bot B with the exact same msg_id still has its own full quota.
    const botB = adapter({ id: "bot-b" })
    expect(
      await botB.send({
        conversationRef: makeRef("bot-b"),
        segments: [{ type: "text", text: "b0" }],
        metadata: { idempotencyKey: "b-0" },
      })
    ).toMatchObject({ ok: true })
  })

  it("stops in-flight sends waiting on accessToken from issuing POSTs after stop() (QQ-A05)", async () => {
    let releaseToken: ((t: string) => void) | undefined
    const accessToken = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseToken = resolve
        })
    )
    mockInvoke.mockResolvedValue(httpResp(200, { id: "should-not-post" }))
    const a = adapter({ accessToken })
    const ref = {
      platform: "qq-official" as const,
      adapterId: "qq-1",
      scene: "c2c",
      sceneId: "user",
      msgId: "stop-race-msg",
      receivedAt: Date.now(),
    }
    const pendingSend = a.send({
      conversationRef: ref,
      segments: [{ type: "markdown", md: "Final" }],
      metadata: { idempotencyKey: "stop-race-final", streamKey: "stop-turn" },
    })
    await until(() => Boolean(releaseToken))
    await a.stop()
    releaseToken!("LATE_TOKEN")
    expect(await pendingSend).toMatchObject({
      ok: false,
      error: { code: "temporary_unavailable", retryable: true },
    })
    expect(httpCalls()).toHaveLength(0)
  })

  it("retries failed interaction ACK on redelivery without re-executing, and fences late errors across restart (QQ-A11)", async () => {
    mockInvoke.mockResolvedValueOnce(httpResp(200, { id: "sent" }))
    const a = adapter()
    await a.send(sendReq({ segments: [keyboardSurface] }))
    const token = JSON.parse(httpCalls()[0]!.body!).keyboard.content.rows[0].buttons[0].action.data
    const dispatch = {
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        id: "ack-retry-press",
        type: 11,
        scene: "group",
        group_openid: "GO",
        group_member_openid: "user",
        timestamp: new Date().toISOString(),
        data: { type: 11, resolved: { button_data: token } },
      },
    }
    let nextDelivery!: (value: IteratorResult<unknown>) => void
    let initial = true
    mockStartGateway.mockReturnValue({
      selfId: "bot",
      dispatches: fakeDispatches(() => {
        if (initial) {
          initial = false
          return Promise.resolve({ done: false, value: dispatch })
        }
        return new Promise((resolve) => {
          nextDelivery = resolve
        })
      }),
    })
    // First PUT fails (500); second PUT succeeds (200).
    mockInvoke
      .mockResolvedValueOnce(httpResp(500, { message: "ack outage" }))
      .mockResolvedValueOnce(httpResp(200, {}))
    const bus = getBus()
    const spy = jest
      .spyOn(bus, "dispatchConnectorCallback")
      .mockImplementation(async (_event, options) => {
        options?.onDecision?.({ status: "accepted", kind: "generic" })
        return "terminal"
      })
    try {
      await a.start(fakeCtx())
      await until(() => spy.mock.calls.length === 1 && httpCalls().some((c) => c.method === "PUT"))
      await new Promise((r) => setTimeout(r, 10))
      nextDelivery({ done: false, value: dispatch })
      await until(() => httpCalls().filter((c) => c.method === "PUT").length === 2)
      // Business callback executed ONLY once while the failed PUT was retried.
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      await a.stop()
      spy.mockRestore()
    }
  })

  it("fences a slow interaction after the 3s ACK timeout and drops stale-generation ACK errors after restart (QQ-A11)", async () => {
    mockInvoke.mockResolvedValueOnce(httpResp(200, { id: "sent" }))
    const a = adapter()
    await a.send(sendReq({ segments: [keyboardSurface] }))
    const token = JSON.parse(httpCalls()[0]!.body!).keyboard.content.rows[0].buttons[0].action.data

    // Part A: slow gate exceeding 3s ACK deadline must not execute callback after returning code=1.
    const slowDispatch = {
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        id: "slow-press",
        type: 11,
        scene: "group",
        group_openid: "GO",
        group_member_openid: "user",
        timestamp: new Date().toISOString(),
        data: { type: 11, resolved: { button_data: token } },
      },
    }
    let releaseGate!: (allowed: boolean) => void
    jest.mocked(gateInboundEvent).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          releaseGate = resolve
        })
    )
    let rejectStalePut!: (err: Error) => void
    mockInvoke.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStalePut = reject
        })
    )
    const bus = getBus()
    const spy = jest.spyOn(bus, "dispatchConnectorCallback")
    let sent = false
    mockStartGateway.mockReturnValue({
      selfId: "bot",
      dispatches: fakeDispatches(() => {
        if (!sent) {
          sent = true
          return Promise.resolve({ done: false, value: slowDispatch })
        }
        return new Promise(() => {})
      }),
    })
    const timers = jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] })
    try {
      await a.start(fakeCtx())
      for (let i = 0; i < 50 && !releaseGate; i++) await new Promise((r) => setImmediate(r))
      expect(releaseGate).toBeDefined()
      timers.advanceTimersByTime(3_100)
      for (let i = 0; i < 50 && !rejectStalePut; i++) await new Promise((r) => setImmediate(r))
      expect(rejectStalePut).toBeDefined()
      releaseGate(true)
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
      // Timed out before callback dispatch — callback must NOT execute after code=1 ACK.
      expect(spy).not.toHaveBeenCalled()

      // Part B: stop + restart, then let the previous generation's PUT reject.
      await a.stop()
      mockStartGateway.mockReturnValue({
        selfId: "bot",
        dispatches: fakeDispatches(() => new Promise(() => {})),
      })
      await a.start(fakeCtx())
      rejectStalePut(new Error("late failure from old generation"))
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
      expect(a.health().reason).toBeUndefined()
    } finally {
      timers.useRealTimers()
      await a.stop()
      spy.mockRestore()
    }
  })

  it("keeps webhook adapter health in starting until listener registration completes (QQ-07)", async () => {
    let resolveListen!: (unlisten: () => void) => void
    const unlisten = jest.fn()
    jest.mocked(listen).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve
        }) as never
    )
    const a = adapter({ transportMode: "webhook" })
    const starting = a.start(fakeCtx())
    await Promise.resolve()
    expect(a.health().state).toBe("starting")
    resolveListen(unlisten)
    await starting
    expect(a.health().state).toBe("running")
    await a.stop()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it.each([
    [40064009, "already_withdrawn_by_other", false],
    [40064010, "already_withdrawn_by_self", false],
    [40064004, "recall_window_expired", false],
    [40062003, "permission_denied", false],
    [50065001, "transient_failure", true],
  ] as const)(
    "classifies QQ recall error code %i as %s (QQ-11)",
    async (errCode, outcome, retryable) => {
      mockInvoke.mockResolvedValueOnce(httpResp(400, { err_code: errCode, message: "recall fail" }))
      const err = await adapter().delete!("group:GO:msg-1").catch((e) => e)
      expect(err).toBeInstanceOf(QQRecallError)
      expect(err).toMatchObject({ outcome, retryable, platformCode: errCode })
    }
  )

  it("claims durable webhook ingress, holds ACK on emit failure, and replays on restart (QQ-04)", async () => {
    const journal = [
      {
        id: "ingress-replay-1",
        payload: JSON.stringify({
          op: 0,
          t: "C2C_MESSAGE_CREATE",
          d: {
            id: "qq-msg-durable-1",
            content: "hello durable",
            timestamp: new Date().toISOString(),
            author: { user_openid: "U-durable" },
          },
        }),
        receivedAt: Date.now(),
        admitted: false,
      },
    ]
    const acked: string[] = []
    const claimed: string[] = []
    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "connectors_webhook_inbound_list") return journal.map((row) => ({ ...row }))
      if (cmd === "connectors_webhook_inbound_claim") {
        const id = String(args?.id ?? "")
        claimed.push(id)
        const row = journal.find((r) => r.id === id)
        if (!row) return false
        row.admitted = true
        return true
      }
      if (cmd === "connectors_webhook_inbound_ack") {
        const id = String(args?.id ?? "")
        acked.push(id)
        const idx = journal.findIndex((r) => r.id === id)
        if (idx >= 0) journal.splice(idx, 1)
        return undefined
      }
      return httpResp(200, {})
    })

    // First run: bus persistence fails transiently — must NOT ACK the journal row.
    const a1 = adapter({ transportMode: "webhook" })
    const emitFail = jest.fn().mockRejectedValueOnce(new Error("dexie_write_failed"))
    await a1.start({ emit: emitFail } as unknown as AdapterContext)
    await until(() => emitFail.mock.calls.length === 1)
    expect(claimed).toEqual(["ingress-replay-1"])
    expect(acked).toEqual([])
    expect(journal).toHaveLength(1)
    expect(journal[0]!.admitted).toBe(true)
    await a1.stop()

    // Restart: the retained row replays with admitted=true, succeeds on emit, and is ACKed once.
    const a2 = adapter({ transportMode: "webhook" })
    const emitOk = jest.fn().mockResolvedValue(undefined)
    await a2.start({ emit: emitOk } as unknown as AdapterContext)
    await until(() => acked.length === 1)
    expect(emitOk).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "qq-msg-durable-1",
        plainText: "hello durable",
      })
    )
    expect(acked).toEqual(["ingress-replay-1"])
    expect(journal).toHaveLength(0)
    await a2.stop()
  })

  it("raises group passive reply cap to 50 only for operator-opted-in developer-admin groups (QQ-02)", async () => {
    const { setQQDeveloperAdminGroup } = await import("@/lib/db/conversation-overrides")
    await setQQDeveloperAdminGroup("qq-official:qq-1:GO-ADMIN", true, "ses-admin")
    mockInvoke.mockResolvedValue(httpResp(200, { id: "sent-ok" }))
    const a = adapter()
    const now = Date.now()
    for (let i = 0; i < 6; i++) {
      const res = await a.send(
        sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene: "group",
            sceneId: "GO-ADMIN",
            msgId: "m-admin-1",
            receivedAt: now,
          },
          metadata: { idempotencyKey: `admin-reply-${i}` },
        })
      )
      expect(res.ok).toBe(true)
    }

    // Standard group without opt-in still caps at 5.
    for (let i = 0; i < 5; i++) {
      const res = await a.send(
        sendReq({
          conversationRef: {
            platform: "qq-official",
            adapterId: "qq-1",
            scene: "group",
            sceneId: "GO-STD",
            msgId: "m-std-1",
            receivedAt: now,
          },
          metadata: { idempotencyKey: `std-reply-${i}` },
        })
      )
      expect(res.ok).toBe(true)
    }
    const sixth = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-1",
          scene: "group",
          sceneId: "GO-STD",
          msgId: "m-std-1",
          receivedAt: now,
        },
        metadata: { idempotencyKey: "std-reply-5" },
      })
    )
    expect(sixth.ok).toBe(false)
    expect(sixth.error?.code).toBe("validation")
  })

  it("supports group-to-sender private replies sharing passive quota and rejects non-friends before consuming quota (QQ-03)", async () => {
    const a = adapter()
    const now = Date.now()
    const groupRef = {
      platform: "qq-official" as const,
      adapterId: "qq-1",
      scene: "group" as const,
      sceneId: "GO",
      msgId: "m-group-priv",
      authorMemberOpenId: "U-friend",
      receivedAt: now,
    }
    const built = await a.buildGroupPrivateReplyTarget!({
      groupConversationKey: "qq-official:qq-1:GO",
      groupConversationRef: groupRef,
    })
    expect(built).toMatchObject({
      conversationKey: "qq-official:qq-1:U-friend",
      recipientUserId: "U-friend",
    })

    // Non-friend (40184001) fails fast with validation and does NOT burn a passive slot.
    mockInvoke.mockImplementationOnce(async () =>
      httpResp(400, { err_code: 40184001, message: "not friend" })
    )
    const denied = await a.send(
      sendReq({
        conversationRef: built!.conversationRef,
        metadata: { idempotencyKey: "priv-non-friend" },
      })
    )
    expect(denied.ok).toBe(false)
    expect(denied.error?.code).toBe("validation")
    expect(denied.error?.message).toMatch(/no friend relationship/i)
    expect(httpCalls().some((c) => c.method === "POST")).toBe(false)

    // Once user is a friend, 4 in-group replies + 1 group-to-C2C private reply succeed,
    // and the 6th combined reply is rejected by the shared 5-reply quota.
    mockInvoke.mockImplementation(async (_cmd: string, args?: { req?: { url?: string } }) => {
      if (args?.req?.url?.includes("/info")) {
        return httpResp(200, { data: { allow_proactive_msg: false } })
      }
      return httpResp(200, { id: "delivered-1" })
    })
    for (let i = 0; i < 4; i++) {
      const ok = await a.send(
        sendReq({
          conversationRef: groupRef,
          metadata: { idempotencyKey: `grp-shared-${i}` },
        })
      )
      expect(ok.ok).toBe(true)
    }
    const privOk = await a.send(
      sendReq({
        conversationRef: built!.conversationRef,
        metadata: { idempotencyKey: "priv-shared-4" },
      })
    )
    expect(privOk.ok).toBe(true)
    expect(
      httpCalls().some((c) => c.method === "POST" && c.url.endsWith("/v2/users/U-friend/messages"))
    ).toBe(true)

    const privOverflow = await a.send(
      sendReq({
        conversationRef: built!.conversationRef,
        metadata: { idempotencyKey: "priv-shared-5" },
      })
    )
    expect(privOverflow.ok).toBe(false)
    expect(privOverflow.error?.code).toBe("validation")
  })

  it("keeps proactive upload HTTP 503 retryable through deliverWithReceipt instead of uncertain (QQ-A02)", async () => {
    const a = adapter({ id: "qq-proactive-503" })
    await a.start(fakeCtx())
    let uploadCalls = 0
    mockInvoke.mockImplementation(async (_cmd: string, args?: { req?: { url?: string } }) => {
      const url = args?.req?.url ?? ""
      if (url.endsWith("/bot_state")) {
        return httpResp(200, { allow_proactive_msg: true, member_role: "admin" })
      }
      if (url.endsWith("/files")) {
        uploadCalls += 1
        return uploadCalls === 1
          ? httpResp(503, { message: "upload backend busy" })
          : httpResp(200, { file_info: "fi-ok" })
      }
      return httpResp(200, { id: "proactive-delivered" })
    })
    const req = sendReq({
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq-proactive-503",
        scene: "group",
        sceneId: "GO-P503",
        receivedAt: Date.now(),
      },
      sendOptions: { mode: "proactive" },
      segments: [{ type: "image", url: "https://cdn.example.com/pic.png" }],
      metadata: { idempotencyKey: "proactive-upload-503" },
    })
    const first = await a.send(req)
    expect(first).toMatchObject({
      ok: false,
      error: { code: "temporary_unavailable", retryable: true },
    })
    const second = await a.send(req)
    expect(second).toMatchObject({
      ok: true,
      platformMessageId: "group:GO-P503:proactive-delivered",
    })
    await a.stop()
  })

  it("honors qqDeveloperAdminGroup 50-reply cap for passive @all group replies (QQ-02/QQ-A04)", async () => {
    const { setQQDeveloperAdminGroup } = await import("@/lib/db/conversation-overrides")
    await setQQDeveloperAdminGroup("qq-official:qq-all-50:GO-ALL", true, "ses-all-50")
    const a = adapter({ id: "qq-all-50" })
    await a.start(fakeCtx())
    mockInvoke.mockImplementation(async (_cmd: string, args?: { req?: { url?: string } }) => {
      if (args?.req?.url?.endsWith("/bot_state")) {
        return httpResp(200, { allow_proactive_msg: false, member_role: "admin" })
      }
      return httpResp(200, { id: "sent-all" })
    })
    const groupRef = {
      platform: "qq-official" as const,
      adapterId: "qq-all-50",
      scene: "group" as const,
      sceneId: "GO-ALL",
      msgId: "msg-all-50",
      receivedAt: Date.now(),
    }
    for (let i = 0; i < 5; i++) {
      const ok = await a.send(
        sendReq({ conversationRef: groupRef, metadata: { idempotencyKey: `pre-all-${i}` } })
      )
      expect(ok.ok).toBe(true)
    }
    const sixthAll = await a.send(
      sendReq({
        conversationRef: groupRef,
        segments: [
          { type: "mention", userId: "all", audience: "all" },
          { type: "text", text: "Notice" },
        ],
        metadata: { idempotencyKey: "sixth-mention-all" },
      })
    )
    expect(sixthAll.ok).toBe(true)
    await a.stop()
  })

  it("returns retryable temporary_unavailable when stopped before proactive pacing (QQ-A05)", async () => {
    const a = adapter({ id: "qq-stop-pace" })
    await a.start(fakeCtx())
    await a.stop()
    mockInvoke.mockImplementation(async (_cmd: string, args?: { req?: { url?: string } }) => {
      if (args?.req?.url?.endsWith("/bot_state")) {
        return httpResp(200, { allow_proactive_msg: true, member_role: "admin" })
      }
      return httpResp(200, { id: "should-not-send" })
    })
    const res = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-stop-pace",
          scene: "group",
          sceneId: "GO-STOP",
          receivedAt: Date.now(),
        },
        sendOptions: { mode: "proactive" },
        metadata: { idempotencyKey: "stop-during-pace" },
      })
    )
    expect(res).toMatchObject({
      ok: false,
      error: { code: "temporary_unavailable", retryable: true },
    })
  })

  it("classifies POST /v2/users/.../messages 40054004 as a non-friend rejection (QQ-03)", async () => {
    const a = adapter({ id: "qq-c2c-40054004" })
    await a.start(fakeCtx())
    mockInvoke.mockImplementation(async (_cmd: string, args?: { req?: { url?: string } }) => {
      const url = args?.req?.url ?? ""
      if (url.endsWith("/info")) {
        // Transient lookup failure falls through to POST /v2/users/{openid}/messages
        return httpResp(500, { message: "temporary info error" })
      }
      return httpResp(200, { code: 40054004, message: "无好友关系" })
    })
    const built = await a.buildGroupPrivateReplyTarget!({
      groupConversationKey: "qq-official:qq-c2c-40054004:GO-NF",
      groupConversationRef: {
        platform: "qq-official",
        adapterId: "qq-c2c-40054004",
        scene: "group",
        sceneId: "GO-NF",
        msgId: "grp-msg-nf",
        authorMemberOpenId: "USER-NF",
        receivedAt: Date.now(),
      },
    })
    const res = await a.send(
      sendReq({
        conversationRef: built!.conversationRef,
        metadata: { idempotencyKey: "priv-40054004" },
      })
    )
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: "platform_4xx",
        retryable: false,
        message: expect.stringMatching(/no friend relationship/i),
      },
    })
    await a.stop()
  })

  it("classifies event_id passive expiry 40034026 as a passive-window rejection (QQ-01)", async () => {
    const a = adapter({ id: "qq-event-40034026" })
    await a.start(fakeCtx())
    mockInvoke.mockResolvedValue(
      httpResp(200, { code: 40034026, message: "请求参数event_id已过期" })
    )
    const res = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-event-40034026",
          scene: "c2c",
          sceneId: "UO-EVT",
          eventId: "evt-expired-1",
          receivedAt: Date.now(),
        },
        metadata: { idempotencyKey: "evt-expired-send" },
      })
    )
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: "platform_4xx",
        retryable: false,
        message: expect.stringMatching(/passive reply rejected/i),
      },
    })
    await a.stop()
  })

  it("keeps HTTP-200 5xx business errors retryable on upload and reconcilable on send (QQ-A02)", async () => {
    const a = adapter({ id: "qq-http200-5xx" })
    await a.start(fakeCtx())
    mockInvoke.mockResolvedValueOnce(
      httpResp(200, { code: 50055002, message: "消息发送异常，请稍后重试" })
    )
    const uploadErr = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-http200-5xx",
          scene: "group",
          sceneId: "GO-200-5XX",
          msgId: "msg-200-upload",
          receivedAt: Date.now(),
        },
        segments: [{ type: "image", url: "https://cdn.example.com/a.png" }],
        metadata: { idempotencyKey: "upload-200-50055002" },
      })
    )
    expect(uploadErr).toMatchObject({
      ok: false,
      error: { code: "temporary_unavailable", retryable: true },
    })

    mockInvoke.mockResolvedValueOnce(
      httpResp(200, { code: 50055002, message: "消息发送异常，请稍后重试" })
    )
    const sendErr = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-http200-5xx",
          scene: "group",
          sceneId: "GO-200-5XX",
          msgId: "msg-200-send",
          receivedAt: Date.now(),
        },
        metadata: { idempotencyKey: "send-200-50055002" },
      })
    )
    expect(sendErr).toMatchObject({
      ok: false,
      error: { code: "platform_5xx", retryable: true },
    })

    mockInvoke.mockResolvedValueOnce(httpResp(200, { code: 50002, message: "频率限制" }))
    const rateLimited = await a.send(
      sendReq({
        conversationRef: {
          platform: "qq-official",
          adapterId: "qq-http200-5xx",
          scene: "group",
          sceneId: "GO-200-5XX",
          msgId: "msg-200-rate",
          receivedAt: Date.now(),
        },
        metadata: { idempotencyKey: "send-200-50002" },
      })
    )
    expect(rateLimited).toMatchObject({
      ok: false,
      error: { code: "rate_limited", retryable: true },
    })
    await a.stop()
  })

  it("rolls back stream checkpoint and passive slot if pre-send asset verification fails transiently (QQ-A02)", async () => {
    const a = adapter({ id: "qq-stream-asset-err" })
    await a.start(fakeCtx())
    const reference = "qqbot-media://image/v1/streamAsset=="
    await rememberConnectorAssets("qq-stream-asset-err", [
      {
        id: "asset-stream-1",
        adapterId: "qq-stream-asset-err",
        reference,
        expiresAt: Date.now() + 60_000,
      },
    ])
    const c2cRef = {
      platform: "qq-official" as const,
      adapterId: "qq-stream-asset-err",
      scene: "c2c" as const,
      sceneId: "UO-ASSET",
      msgId: "msg-stream-asset",
      receivedAt: Date.now(),
    }
    // Open stream with a plain preview first so finish() enters streams.request.
    mockInvoke.mockResolvedValueOnce(httpResp(200, { id: "stream-asset-1" }))
    await a.streamReply!({
      conversationRef: c2cRef,
      streamKey: "stream-asset-key",
      text: "Hello",
    })
    // Now make Dexie inboundLedger.where("namespace").equals("connector-asset")
    // fail transiently on the second lookup (inside streams.request, after send()'s
    // entry check already succeeded).
    const ledger = getDb().inboundLedger
    const origWhere = ledger.where.bind(ledger)
    let assetQueryCalls = 0
    const spy = jest.spyOn(ledger, "where").mockImplementation(((index: string) => {
      const clause = origWhere(index as never)
      if (index !== "namespace") return clause
      const origEquals = clause.equals.bind(clause)
      return {
        ...clause,
        equals: (value: unknown) => {
          const collection = origEquals(value as never)
          if (value !== "connector-asset") return collection
          const origToArray = collection.toArray.bind(collection)
          return {
            ...collection,
            toArray: async () => {
              assetQueryCalls += 1
              if (assetQueryCalls === 2) {
                throw new Error("IndexedDB transaction aborted")
              }
              return origToArray()
            },
          }
        },
      }
    }) as typeof ledger.where)
    try {
      const first = await a.send(
        sendReq({
          conversationRef: c2cRef,
          segments: [{ type: "markdown", md: `Hello ![img](${reference})` }],
          metadata: { idempotencyKey: "stream-asset-final", streamKey: "stream-asset-key" },
        })
      )
      expect(first).toMatchObject({
        ok: false,
        error: { code: "temporary_unavailable", retryable: true },
      })
      // Checkpoint must remain open (not poisoned to uncertain), so retry completes cleanly.
      mockInvoke.mockResolvedValueOnce(httpResp(200, { id: "stream-asset-1" }))
      const retry = await a.send(
        sendReq({
          conversationRef: c2cRef,
          segments: [{ type: "markdown", md: `Hello ![img](${reference})` }],
          metadata: { idempotencyKey: "stream-asset-final", streamKey: "stream-asset-key" },
        })
      )
      expect(retry).toMatchObject({
        ok: true,
        platformMessageId: "c2c:UO-ASSET:stream-asset-1",
      })
    } finally {
      spy.mockRestore()
    }
    await a.stop()
  })

  it("classifies recall 40061001 as non-retryable invalid_request and HTTP 429 as transient_failure (QQ-11)", async () => {
    const a = adapter({ id: "qq-recall-40061001" })
    mockInvoke.mockResolvedValueOnce(httpResp(200, { code: 40061001, message: "请求参数无效" }))
    await expect(a.delete!("group:GO-1:M-BAD")).rejects.toMatchObject({
      name: "QQRecallError",
      outcome: "invalid_request",
      retryable: false,
      platformCode: 40061001,
    })

    mockInvoke.mockResolvedValueOnce(httpResp(429, { message: "rate limited" }))
    await expect(a.delete!("group:GO-1:M-RL")).rejects.toMatchObject({
      name: "QQRecallError",
      outcome: "transient_failure",
      retryable: true,
    })
  })
})
