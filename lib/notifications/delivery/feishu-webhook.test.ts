/**
 * Tests for lib/notifications/delivery/feishu-webhook.ts — the one-way
 * Feishu webhook executor. Covers the secret-ref split, the HMAC sign, the
 * request-body shape (text vs interactive card), and — most importantly —
 * the attempt-outcome classification across the full platform-response
 * matrix, all via injected deps (no network, no Tauri).
 */

import {
  splitSecretRef,
  feishuSign,
  buildFeishuWebhookBody,
  deliverFeishuWebhook,
  type FeishuWebhookDeps,
} from "./feishu-webhook"
import type { NotificationTarget } from "@cognia/plugin-contract/types/notifications/target"
import type { NotificationRenderedPayload } from "@cognia/plugin-contract/types/notifications/result"
import type { TauriHttpResponse } from "@cognia/plugin-contract/types/connectors/adapter"

const payload: NotificationRenderedPayload = {
  title: "Deploy failed",
  body: "boom",
  level: "error",
  disclosureLevel: "internal",
  clippedFactCount: 0,
  contentHash: "h",
}

function target(over: { signing?: string; malformed?: boolean } = {}): NotificationTarget {
  return {
    id: "t1",
    version: 1,
    scope: { namespaceId: "n", accountId: "a", authorityHostId: "h" },
    scopeKey: "sk",
    label: "wh",
    address: {
      kind: "feishu-webhook",
      endpointSecretRef: over.malformed ? "nocolon" : "svc:acct",
      ...(over.signing ? { signingSecretRef: over.signing } : {}),
      region: "feishu",
    },
    addressFingerprint: "fp",
    enabled: true,
    enabledKey: 1,
    consent: { mode: "proactive", grantRef: "g", grantedBy: "a", grantedAt: 0 },
    disclosureProfileId: "internal",
    locale: "en",
    timezone: "UTC",
    createdAt: 0,
    updatedAt: 0,
  }
}

function deps(over: Partial<FeishuWebhookDeps> = {}): FeishuWebhookDeps {
  return {
    sendHttp:
      over.sendHttp ?? (async () => ({ status: 200, body: '{"code":0}' }) as TauriHttpResponse),
    resolveSecret:
      over.resolveSecret ?? (async (ref) => (ref === "svc:acct" ? "https://hook/secret" : null)),
    now: over.now ?? (() => 1_700_000_000_000),
    ...(over.hmacSha256Base64 ? { hmacSha256Base64: over.hmacSha256Base64 } : {}),
  }
}

function http(status: number, body: unknown): TauriHttpResponse {
  return {
    status,
    body: typeof body === "string" ? body : JSON.stringify(body),
  } as TauriHttpResponse
}

describe("splitSecretRef", () => {
  it("splits a `{service}:{account}` ref", () => {
    expect(splitSecretRef("svc:acct")).toEqual({ service: "svc", account: "acct" })
  })

  it("keeps a colon inside the account half", () => {
    expect(splitSecretRef("svc:a:b")).toEqual({ service: "svc", account: "a:b" })
  })

  it("returns null for a malformed ref", () => {
    expect(splitSecretRef("nocolon")).toBeNull()
    expect(splitSecretRef(":acct")).toBeNull()
    expect(splitSecretRef("svc:")).toBeNull()
  })
})

describe("feishuSign", () => {
  it("signs the empty message with the `{ts}\\n{secret}` key", async () => {
    const seen: { key?: string; message?: string } = {}
    const sign = await feishuSign("1700000000", "sekret", async (k, m) => {
      seen.key = k
      seen.message = m
      return "SIGNATURE"
    })
    expect(seen.key).toBe("1700000000\nsekret")
    expect(seen.message).toBe("")
    expect(sign).toBe("SIGNATURE")
  })
})

describe("buildFeishuWebhookBody", () => {
  it("always builds a Card JSON 2.0 body even when there are no actions", () => {
    const body = buildFeishuWebhookBody({ payload })
    expect(body.msg_type).toBe("interactive")
    const card = body.card as {
      schema: string
      config: { summary: { content: string }; wide_screen_mode?: boolean }
      header: { template: string; title: { content: string }; icon: { token: string } }
      body: { elements: Array<Record<string, unknown>> }
    }
    expect(card.schema).toBe("2.0")
    expect(card.config.wide_screen_mode).toBeUndefined()
    expect(card.config.summary.content).toContain("Deploy failed")
    expect(card.header).toMatchObject({
      template: "red",
      title: { content: "Deploy failed" },
      icon: { token: "error_filled" },
    })
    expect(JSON.stringify(card.body.elements)).toContain("boom")
  })

  it("maps each notification level to its Card 2.0 header template and icon", () => {
    const cases = [
      ["info", "wathet", "info_outlined"],
      ["success", "green", "succeed_filled"],
      ["warning", "orange", "warning_outlined"],
      ["error", "red", "error_filled"],
    ] as const
    for (const [level, template, icon] of cases) {
      const card = buildFeishuWebhookBody({ payload: { ...payload, level } }).card as {
        header: { template: string; icon: { token: string } }
      }
      expect(card.header.template).toBe(template)
      expect(card.header.icon.token).toBe(icon)
    }
  })

  it("renders valid HTTPS actions in a flow row with primary/default hierarchy and degrades non-HTTP refs", () => {
    const withActions: NotificationRenderedPayload = {
      ...payload,
      body: "Host: runner-01\n<at id=all></at>\n+2 more",
      clippedFactCount: 2,
      actions: [
        { kind: "open", label: "Open run", ref: "https://example.com/runs/1" },
        { kind: "open", label: "Guide", ref: "https://example.com/guide" },
        { kind: "open", label: "Desktop", ref: "cognia://notifications/n1" },
      ],
    }
    const body = buildFeishuWebhookBody({ payload: withActions })
    const card = body.card as { body: { elements: Array<Record<string, unknown>> } }
    const serialized = JSON.stringify(card)
    // Untrusted `<at` is escaped so it cannot mass-mention the chat.
    expect(serialized).not.toContain("<at id=all>")
    expect(serialized).toContain("&#60;at id=all&#62;")
    const buttonRow = card.body.elements.find((el) => el.tag === "column_set") as {
      flex_mode: string
      columns: Array<{
        elements: Array<{ type: string; behaviors: Array<{ default_url: string }> }>
      }>
    }
    expect(buttonRow.flex_mode).toBe("flow")
    expect(buttonRow.columns).toHaveLength(2)
    expect(buttonRow.columns[0].elements[0].type).toBe("primary_filled")
    expect(buttonRow.columns[0].elements[0].behaviors[0].default_url).toBe(
      "https://example.com/runs/1"
    )
    expect(buttonRow.columns[1].elements[0].type).toBe("default")
    // Clipped count and non-HTTP deep link move to the quiet notation footer.
    const footer = card.body.elements.at(-1) as { content: string; text_size: string }
    expect(footer.text_size).toBe("notation")
    expect(footer.content).toContain("+2 more")
    expect(footer.content).toContain("cognia://notifications/n1")
  })

  it("renders Chinese fullwidth-colon Key：Value alert lines as compact 2x2 grey-50 tiles", () => {
    const zhAlert: NotificationRenderedPayload = {
      ...payload,
      title: "支付回调服务健康检查失败",
      body: "连续 3 次探针超时。\n服务名：payment-callback\n集群：cn-east-prod-02\n错误码：504 Gateway Timeout\n影响比例：12.4%",
    }
    const body = buildFeishuWebhookBody({ payload: zhAlert })
    const card = body.card as { body: { elements: Array<Record<string, unknown>> } }
    const tileRows = card.body.elements.filter(
      (el) => el.tag === "column_set" && el.flex_mode === "bisect"
    )
    expect(tileRows).toHaveLength(2)
    expect(JSON.stringify(tileRows)).toContain("payment-callback")
    expect(JSON.stringify(tileRows)).toContain("cn-east-prod-02")
    expect(JSON.stringify(tileRows)).toContain("504 Gateway Timeout")
  })

  it("ignores whitespace-only fullwidth-colon lines and merges >8 fact overflow into clippedNote", () => {
    const manyFacts: NotificationRenderedPayload = {
      ...payload,
      body: [
        "状态：   ",
        ...Array.from({ length: 10 }, (_, i) => `指标${i + 1}：val-${i + 1}`),
      ].join("\n"),
      clippedFactCount: 2,
    }
    const body = buildFeishuWebhookBody({ payload: manyFacts })
    const card = body.card as { body: { elements: Array<Record<string, unknown>> } }
    const serialized = JSON.stringify(card)
    expect(serialized).not.toContain("**  **")
    expect(serialized).not.toContain("****")
    const footer = card.body.elements.at(-1) as { content?: string }
    expect(footer.content).toContain("+4 more")
  })

  it("stamps timestamp + sign when provided", () => {
    const body = buildFeishuWebhookBody({ payload, timestampSec: "100", sign: "SIG" })
    expect(body.timestamp).toBe("100")
    expect(body.sign).toBe("SIG")
  })
})

describe("deliverFeishuWebhook", () => {
  it("accepts on a code:0 envelope + surfaces the message id", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(200, { code: 0, data: { message_id: "om_1" } }) }),
    })
    expect(result.outcome).toBe("accepted")
    expect(result.platformMessageId).toBe("om_1")
  })

  it("returns invalid-target for a non-webhook address", async () => {
    const t = target()
    t.address = { kind: "connector", adapterId: "a", deliveryTarget: {} as never }
    const result = await deliverFeishuWebhook({ target: t, payload, deps: deps() })
    expect(result.outcome).toBe("invalid-target")
    expect(result.errorCode).toBe("not-a-webhook-target")
  })

  it("returns invalid-target for a malformed endpoint ref", async () => {
    const result = await deliverFeishuWebhook({
      target: target({ malformed: true }),
      payload,
      deps: deps(),
    })
    expect(result.outcome).toBe("invalid-target")
    expect(result.errorCode).toBe("endpoint-ref-malformed")
  })

  it("returns invalid-target when the endpoint secret does not resolve", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ resolveSecret: async () => null }),
    })
    expect(result.outcome).toBe("invalid-target")
    expect(result.errorCode).toBe("endpoint-secret-missing")
  })

  it("sends unsigned when the signing secret does not resolve", async () => {
    const seenBodies: string[] = []
    const result = await deliverFeishuWebhook({
      target: target({ signing: "svc:sign" }),
      payload,
      deps: deps({
        resolveSecret: async (ref) => (ref === "svc:acct" ? "https://hook" : null),
        sendHttp: async (req) => {
          seenBodies.push(String(req.body))
          return http(200, { code: 0 })
        },
      }),
    })
    expect(result.outcome).toBe("accepted")
    expect(JSON.parse(seenBodies[0]).sign).toBeUndefined()
  })

  it("signs when the signing secret resolves", async () => {
    const seenBodies: string[] = []
    await deliverFeishuWebhook({
      target: target({ signing: "svc:sign" }),
      payload,
      deps: deps({
        resolveSecret: async (ref) =>
          ref === "svc:acct" ? "https://hook" : ref === "svc:sign" ? "SIGNSECRET" : null,
        hmacSha256Base64: async () => "SIGVAL",
        sendHttp: async (req) => {
          seenBodies.push(String(req.body))
          return http(200, { code: 0 })
        },
      }),
    })
    expect(JSON.parse(seenBodies[0]).sign).toBe("SIGVAL")
    expect(JSON.parse(seenBodies[0]).timestamp).toBe("1700000000")
  })

  it("classifies a transport fault as timeout-unknown (never blindly re-sent)", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({
        sendHttp: async () => {
          throw new Error("ECONNRESET")
        },
      }),
    })
    expect(result.outcome).toBe("timeout-unknown")
  })

  it("classifies HTTP 429 as rate-limited", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(429, {}) }),
    })
    expect(result.outcome).toBe("rate-limited")
  })

  it("classifies 401/403 as auth-failed", async () => {
    expect(
      (
        await deliverFeishuWebhook({
          target: target(),
          payload,
          deps: deps({ sendHttp: async () => http(401, {}) }),
        })
      ).outcome
    ).toBe("auth-failed")
    expect(
      (
        await deliverFeishuWebhook({
          target: target(),
          payload,
          deps: deps({ sendHttp: async () => http(403, {}) }),
        })
      ).outcome
    ).toBe("auth-failed")
  })

  it("classifies 404/410 as invalid-target", async () => {
    expect(
      (
        await deliverFeishuWebhook({
          target: target(),
          payload,
          deps: deps({ sendHttp: async () => http(404, {}) }),
        })
      ).outcome
    ).toBe("invalid-target")
    expect(
      (
        await deliverFeishuWebhook({
          target: target(),
          payload,
          deps: deps({ sendHttp: async () => http(410, {}) }),
        })
      ).outcome
    ).toBe("invalid-target")
  })

  it("classifies a 5xx as network-error (retryable)", async () => {
    expect(
      (
        await deliverFeishuWebhook({
          target: target(),
          payload,
          deps: deps({ sendHttp: async () => http(500, {}) }),
        })
      ).outcome
    ).toBe("network-error")
  })

  it("classifies a non-2xx non-special status as rejected", async () => {
    expect(
      (
        await deliverFeishuWebhook({
          target: target(),
          payload,
          deps: deps({ sendHttp: async () => http(400, {}) }),
        })
      ).outcome
    ).toBe("rejected")
  })

  it("treats a 2xx with an unparseable body as accepted-but-unverified", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(200, "not json") }),
    })
    expect(result.outcome).toBe("accepted")
  })

  it("classifies a Feishu rate code (11232) as rate-limited", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(200, { code: 11232, msg: "rate" }) }),
    })
    expect(result.outcome).toBe("rate-limited")
  })

  it("classifies a Feishu sign code (19021) as auth-failed", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(200, { code: 19021, msg: "sign match fail" }) }),
    })
    expect(result.outcome).toBe("auth-failed")
  })

  it("classifies an unknown nonzero code as rejected", async () => {
    const result = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(200, { code: 99999, msg: "weird" }) }),
    })
    expect(result.outcome).toBe("rejected")
  })

  it("classifies 200 JSON null or array as timeout-unknown rather than throwing (A08)", async () => {
    const resNull = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(200, "null") }),
    })
    expect(resNull.outcome).toBe("timeout-unknown")

    const resArr = await deliverFeishuWebhook({
      target: target(),
      payload,
      deps: deps({ sendHttp: async () => http(200, "[]") }),
    })
    expect(resArr.outcome).toBe("timeout-unknown")
  })
})

describe("buildFeishuWebhookBody structured fact tiles", () => {
  it("renders >=2 Key: Value lines as a 2-column grey-50 fact grid", () => {
    const body = buildFeishuWebhookBody({
      payload: {
        title: "API 网关告警",
        body: "错误率超阈值\n服务: connector-gateway\n区域: cn-north-1\nP99 延迟: 2840 ms",
        level: "error",
        disclosureLevel: "internal",
        contentHash: "hash-kv-1",
        clippedFactCount: 2,
        actions: [{ kind: "link", label: "查看看板", ref: "https://monitor.example.com/gw" }],
      },
    })
    const json = JSON.stringify(body)
    expect(json).toContain('"flex_mode":"bisect"')
    expect(json).toContain("connector-gateway")
    expect(json).toContain("cn-north-1")
    expect(json).toContain("2840 ms")
    expect(json).toContain("+2 more")
  })
})
