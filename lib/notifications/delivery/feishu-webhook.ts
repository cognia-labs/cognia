// Notification V2 Feishu one-way webhook executor.
//
// A `feishu-webhook` target is a one-way custom-bot webhook — no app
// credentials, no adapter instance, just the signed URL. It does NOT ride
// the governed outbound queue (that lane is for bound-conversation
// connector targets); this executor is the delivery path the webhook's
// intents run through, with the same intent/attempt durability contract.
//
// Secret handling is strict: `endpointSecretRef` is a `{service}:{account}`
// keyring REFERENCE resolved to the webhook URL at send time — the URL
// itself (which carries the bot secret) is never persisted on the target,
// logged, or exported. The optional `signingSecretRef` resolves to the
// Feishu signing secret for the timestamp+HMAC-SHA256 `sign` field.
//
// The HTTP call goes through `connectorsHttpRequest` — the governed outbound
// HTTP path — so TLS, timeout, and the connector audit trail stay uniform.
// The executor is DI-shaped (`sendHttp`, `resolveSecret`, `now`) so it's
// unit-testable with no Tauri and no network.

import type { NotificationTarget } from "@cognia/plugin-contract/types/notifications/target"
import type { NotificationRenderedPayload } from "@cognia/plugin-contract/types/notifications/result"
import type { NotificationAttemptOutcome } from "@cognia/plugin-contract/types/notifications/delivery"
import type {
  TauriHttpRequest,
  TauriHttpResponse,
} from "@cognia/plugin-contract/types/connectors/adapter"

/** The deps the executor needs — injected for testability + shell swaps. */
export interface FeishuWebhookDeps {
  /** POST a governed outbound HTTP request (the Tauri connector path). */
  sendHttp: (req: TauriHttpRequest) => Promise<TauriHttpResponse>
  /** Resolve a `{service}:{account}` secret ref to its value. */
  resolveSecret: (ref: string) => Promise<string | null>
  /** Wall-clock ms — injected for deterministic tests. */
  now?: () => number
  /** Optional HMAC-SHA256 hex signer — injected; defaults to Web Crypto. */
  hmacSha256Base64?: (key: string, message: string) => Promise<string>
}

export interface FeishuWebhookResult {
  outcome: NotificationAttemptOutcome
  /** Feishu's `code`/`StatusCode` — 0 means accepted. */
  platformCode?: number
  platformMessage?: string
  errorCode?: string
  /** Feishu's message id when the response carries one. */
  platformMessageId?: string
}

/** The `{service}:{account}` secret-ref split. `null` on a malformed ref. */
export function splitSecretRef(ref: string): { service: string; account: string } | null {
  const idx = ref.indexOf(":")
  if (idx <= 0 || idx === ref.length - 1) return null
  return { service: ref.slice(0, idx), account: ref.slice(idx + 1) }
}

/**
 * Compute the Feishu webhook `sign` — Base64(HMAC-SHA256(key=`{ts}\n{secret}`,
 * message="")) . Feishu's documented scheme signs the EMPTY message with a
 * key derived from timestamp+secret. Injected `hmacSha256Base64` lets tests
 * pin the value; the default uses Web Crypto.
 */
export async function feishuSign(
  timestampSec: string,
  secret: string,
  signer?: (key: string, message: string) => Promise<string>
): Promise<string> {
  const hmac = signer ?? defaultHmacSha256Base64
  return hmac(`${timestampSec}\n${secret}`, "")
}

async function defaultHmacSha256Base64(key: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message))
  // Base64 of the raw digest bytes.
  let bin = ""
  for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b)
  return btoa(bin)
}

interface FeishuWebhookTone {
  template: "wathet" | "green" | "orange" | "red"
  color: "blue" | "green" | "orange" | "red"
  icon: "info_outlined" | "succeed_filled" | "warning_outlined" | "error_filled"
  tag: string
}

const FEISHU_WEBHOOK_TONES: Record<string, FeishuWebhookTone> = {
  error: { template: "red", color: "red", icon: "error_filled", tag: "错误" },
  warning: { template: "orange", color: "orange", icon: "warning_outlined", tag: "告警" },
  success: { template: "green", color: "green", icon: "succeed_filled", tag: "成功" },
  info: { template: "wathet", color: "blue", icon: "info_outlined", tag: "通知" },
}

const HTTP_URL_PATTERN = /^https?:\/\/\S+$/i
const CLIPPED_LINE_PATTERN = /^\+(\d+)\s+more$/i

/**
 * Escape untrusted notification text for Card 2.0 `markdown` elements.
 * Keeps zero runtime `@/` imports so Node CI scripts can import `feishuSign`
 * directly and `notifications` stays in the `kernel` layer.
 */
function escapeWebhookCardMarkdown(text: string): string {
  return text.replace(/[&<>\\`*_~[\]()#$!|]/g, (char) => `&#${char.charCodeAt(0)};`)
}

function webhookToneForLevel(level: string): FeishuWebhookTone {
  return FEISHU_WEBHOOK_TONES[level] ?? FEISHU_WEBHOOK_TONES.info
}

function isHttpUrl(url: string): boolean {
  if (!HTTP_URL_PATTERN.test(url.trim())) return false
  try {
    const parsed = new URL(url.trim())
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * The Feishu webhook request body for a rendered payload.
 *
 * Always emits Card JSON 2.0 (`schema: "2.0"`) aligned with Cognia's shared
 * Feishu visual grammar (`card-kit.ts`) so even action-less alerts preserve
 * severity colour, icon, summary preview, and quiet clipped-fact footers.
 */
export function buildFeishuWebhookBody(input: {
  payload: NotificationRenderedPayload
  timestampSec?: string
  sign?: string
}): Record<string, unknown> {
  const { payload } = input
  const tone = webhookToneForLevel(payload.level)
  const title = payload.title.trim() || "Cognia"

  // Extract trailing `+N more` lines already folded into `payload.body`
  // upstream so they render in the quiet notation footer rather than body prose.
  const rawLines = payload.body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const bodyLines: string[] = []
  let clippedNote: string | undefined
  for (const line of rawLines) {
    const match = CLIPPED_LINE_PATTERN.exec(line)
    if (match) {
      clippedNote = `+${match[1]} more`
    } else {
      bodyLines.push(line)
    }
  }
  if (!clippedNote && payload.clippedFactCount > 0) {
    clippedNote = `+${payload.clippedFactCount} more`
  }

  // Detect structured `Key: Value` / `键：值` fact lines (when >=2 exist) and
  // render them as a crisp 2-column grey-50 tile grid instead of a flat text wall.
  // Require whitespace after ASCII `:` (avoids matching `14:00` or `https://`),
  // while allowing optional whitespace after Chinese fullwidth `：`.
  const FACT_LINE_RE = /^([^:\uFF1A\n]{1,24})(?::\s+|\uFF1A\s*)(.+)$/
  const proseLines: string[] = []
  const factPairs: Array<{ label: string; value: string }> = []
  for (const line of bodyLines) {
    const m = FACT_LINE_RE.exec(line)
    const val = m?.[2]?.trim() ?? ""
    if (m && val.length > 0 && val.length <= 120 && !/^https?$/i.test(m[1]!.trim())) {
      factPairs.push({ label: m[1]!.trim(), value: val })
    } else {
      proseLines.push(line)
    }
  }
  const useFactGrid = factPairs.length >= 2
  const finalProse = useFactGrid ? proseLines : bodyLines

  const elements: Record<string, unknown>[] = []
  if (finalProse.length > 0 || !useFactGrid) {
    elements.push({
      tag: "markdown",
      content: finalProse.length > 0 ? finalProse.map(escapeWebhookCardMarkdown).join("\n") : "—",
    })
  }
  if (useFactGrid) {
    const visibleFacts = factPairs.slice(0, 8)
    const droppedFacts = factPairs.length - visibleFacts.length
    if (droppedFacts > 0) {
      const existingCount = clippedNote ? Number.parseInt(clippedNote.slice(1), 10) || 0 : 0
      clippedNote = `+${existingCount + droppedFacts} more`
    }
    for (let i = 0; i < visibleFacts.length; i += 2) {
      const pair = visibleFacts.slice(i, i + 2)
      elements.push({
        tag: "column_set",
        flex_mode: pair.length === 2 ? "bisect" : "none",
        horizontal_spacing: "8px",
        columns: pair.map((fact) => ({
          tag: "column",
          width: "weighted",
          weight: 1,
          background_style: "grey-50",
          padding: "8px 10px 8px 10px",
          vertical_spacing: "2px",
          elements: [
            {
              tag: "markdown",
              content: `<font color='grey'>${escapeWebhookCardMarkdown(fact.label)}</font>\n**${escapeWebhookCardMarkdown(fact.value)}**`,
              text_size: "notation",
            },
          ],
        })),
      })
    }
  }

  const linkActions: Array<{ label: string; url: string }> = []
  const fallbackRefs: string[] = []
  for (const action of payload.actions ?? []) {
    const label = action.label.trim() || "Open"
    const ref = action.ref.trim()
    if (isHttpUrl(ref)) {
      linkActions.push({ label, url: ref })
    } else if (ref) {
      fallbackRefs.push(`${label}: ${ref}`)
    }
  }

  if (linkActions.length > 0) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: linkActions.slice(0, 5).map((action, index) => ({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: action.label },
            type: index === 0 ? "primary_filled" : "default",
            size: "small",
            ...(index === 0 ? { icon: { tag: "standard_icon", token: "sharelink_outlined" } } : {}),
            behaviors: [{ type: "open_url", default_url: action.url }],
          },
        ],
      })),
    })
  }

  const footerParts = [clippedNote, ...fallbackRefs].filter((part): part is string => Boolean(part))
  if (footerParts.length > 0) {
    elements.push(
      { tag: "hr", margin: "2px 0 -2px 0" },
      {
        tag: "markdown",
        content: `<font color='grey'>${escapeWebhookCardMarkdown(footerParts.join(" · "))}</font>`,
        text_size: "notation",
      }
    )
  }

  const summary = bodyLines[0] ? `${title} · ${bodyLines[0]}` : title
  const body: Record<string, unknown> = {
    msg_type: "interactive",
    card: {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
        summary: { content: summary.slice(0, 120) },
      },
      header: {
        title: { tag: "plain_text", content: title },
        icon: { tag: "standard_icon", token: tone.icon, color: tone.color },
        text_tag_list: [
          {
            tag: "text_tag",
            text: { tag: "plain_text", content: tone.tag },
            color: tone.color,
          },
        ],
        template: tone.template,
        padding: "12px 16px 12px 16px",
      },
      body: {
        padding: "12px 16px 16px 16px",
        vertical_spacing: "8px",
        elements,
      },
    },
  }
  if (input.timestampSec) body.timestamp = input.timestampSec
  if (input.sign) body.sign = input.sign
  return body
}

/**
 * Deliver ONE rendered payload to a `feishu-webhook` target. Resolves the
 * endpoint + signing secrets, POSTs the card/text, and classifies the
 * result into an attempt outcome. Never throws for a platform refusal —
 * refusals are `rejected`/`rate-limited` outcomes, not exceptions; only a
 * transport-level fault (or a missing secret, which is a local validation
 * failure) surfaces as a non-`accepted` outcome.
 */
export type FeishuWebhookPreSendDecision =
  | { ok: true }
  | {
      ok: false
      outcome: "cancelled" | "invalid-target" | "content-rejected" | "internal-error"
      errorCode: string
    }

export async function deliverFeishuWebhook(input: {
  target: NotificationTarget
  payload: NotificationRenderedPayload
  deps: FeishuWebhookDeps
  /** Final pre-wire recheck after credential resolution (revocation, personal guard, stop). */
  beforeSend?: () => Promise<FeishuWebhookPreSendDecision>
}): Promise<FeishuWebhookResult> {
  const { target, payload, deps } = input
  if (target.address.kind !== "feishu-webhook") {
    return { outcome: "invalid-target", errorCode: "not-a-webhook-target" }
  }
  const address = target.address
  const now = deps.now?.() ?? Date.now()

  // Resolve the endpoint URL — the secret ref is `{service}:{account}`. A
  // keyring fault is a local dependency failure (the send never reached the
  // platform), so it surfaces as a retryable `internal-error`, never a throw.
  const endpoint = splitSecretRef(address.endpointSecretRef)
  if (!endpoint) {
    return { outcome: "invalid-target", errorCode: "endpoint-ref-malformed" }
  }
  let url: string | null
  try {
    url = await deps.resolveSecret(address.endpointSecretRef)
  } catch {
    return { outcome: "internal-error", errorCode: "endpoint-secret-fault" }
  }
  if (!url) {
    // A missing endpoint credential is a local validation failure — the send
    // never happened, so it's classified as invalid-target, NOT a platform send.
    return { outcome: "invalid-target", errorCode: "endpoint-secret-missing" }
  }

  // Optional signature — resolve the signing secret and stamp `sign`.
  let timestampSec: string | undefined
  let sign: string | undefined
  if (address.signingSecretRef) {
    let signSecret: string | null
    try {
      signSecret = await deps.resolveSecret(address.signingSecretRef)
    } catch {
      return { outcome: "internal-error", errorCode: "signing-secret-fault" }
    }
    if (signSecret) {
      timestampSec = Math.floor(now / 1000).toString()
      sign = await feishuSign(timestampSec, signSecret, deps.hmacSha256Base64)
    }
    // A missing signing secret means "send unsigned" — Feishu accepts
    // unsigned webhooks when signature verification isn't enforced on the bot.
  }

  const body = buildFeishuWebhookBody({
    payload,
    ...(timestampSec ? { timestampSec } : {}),
    ...(sign ? { sign } : {}),
  })

  if (input.beforeSend) {
    try {
      const gate = await input.beforeSend()
      if (!gate.ok) {
        return { outcome: gate.outcome, errorCode: gate.errorCode }
      }
    } catch {
      return { outcome: "internal-error", errorCode: "pre-send-gate-fault" }
    }
  }

  let response: TauriHttpResponse
  try {
    response = await deps.sendHttp({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: 10_000,
    })
  } catch {
    // Transport fault — the send may or may not have landed. Classify
    // conservatively as unknown — the reconciler reconciles, never re-sends.
    return { outcome: "timeout-unknown", errorCode: "transport-fault" }
  }

  // Once `sendHttp` has executed, no post-wire parsing or classification fault
  // may escape as an exception (which the sender would mistake for a pre-wire
  // retryable internal error). Ambiguous 2xx envelopes map to `timeout-unknown`.
  try {
    if (response.status === 429) {
      return { outcome: "rate-limited", errorCode: "http-429" }
    }
    if (response.status === 401 || response.status === 403) {
      return { outcome: "auth-failed", errorCode: `http-${response.status}` }
    }
    if (response.status === 404 || response.status === 410) {
      return { outcome: "invalid-target", errorCode: `http-${response.status}` }
    }
    if (response.status >= 500) {
      return { outcome: "network-error", errorCode: `http-${response.status}` }
    }
    if (response.status < 200 || response.status >= 300) {
      return { outcome: "rejected", errorCode: `http-${response.status}` }
    }

    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(response.body)
    } catch {
      // A 2xx with a non-JSON body (e.g. plain-text gateway ack) is treated as
      // accepted-but-unverified — the platform acknowledged the request.
      return { outcome: "accepted" }
    }
    if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
      return { outcome: "timeout-unknown", errorCode: "malformed-2xx-envelope" }
    }
    const parsed = parsedRaw as {
      code?: unknown
      StatusCode?: unknown
      msg?: unknown
      data?: { message_id?: unknown } | null
    }
    const rawCode =
      typeof parsed.code === "number"
        ? parsed.code
        : typeof parsed.StatusCode === "number"
          ? parsed.StatusCode
          : null
    if (rawCode === null || !Number.isFinite(rawCode)) {
      return { outcome: "timeout-unknown", errorCode: "malformed-2xx-envelope" }
    }
    const code = rawCode
    if (code === 0) {
      const messageId =
        parsed.data && typeof parsed.data === "object" && typeof parsed.data.message_id === "string"
          ? parsed.data.message_id
          : undefined
      return {
        outcome: "accepted",
        platformCode: 0,
        ...(messageId ? { platformMessageId: messageId } : {}),
      }
    }
    const msg = typeof parsed.msg === "string" ? parsed.msg : ""
    const lower = msg.toLowerCase()
    if (code === 11232 || lower.includes("rate") || lower.includes("frequency")) {
      return { outcome: "rate-limited", platformCode: code, platformMessage: msg }
    }
    if (code === 19021 || code === 19022 || lower.includes("sign")) {
      return { outcome: "auth-failed", platformCode: code, platformMessage: msg }
    }
    if (code === 23027 || lower.includes("not found") || lower.includes("invalid")) {
      return { outcome: "invalid-target", platformCode: code, platformMessage: msg }
    }
    return { outcome: "rejected", platformCode: code, platformMessage: msg }
  } catch {
    return { outcome: "timeout-unknown", errorCode: "post-send-fault" }
  }
}
