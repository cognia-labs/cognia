/**
 * QQ Official Bot webhook transport (TS subscriber).
 *
 * QQ is deprecating the WebSocket gateway for official bots; webhook mode
 * receives the same DISPATCH envelopes over an inbound HTTPS callback
 * instead. The Rust webhook route (`axum_app.rs::qq_official_webhook_handler`)
 * verifies the seeded-Ed25519 signature (`X-Signature-Ed25519` over
 * `timestamp ++ body`), answers the op-13 URL-validation challenge IN-BAND
 * (op 13 never reaches TS) and journals every verified op-0 envelope BEFORE
 * ACKing with `{"op":12,"d":0}` (QQ-04).
 */

import { journaledWebhook, type Journaled } from "../_shared/journaled-webhook"
import type { QQDispatch } from "./parse"

export type QQWebhookDispatch = Journaled<QQDispatch>

export interface WebhookOptions {
  adapterId: string
  signal: AbortSignal
  /** Invoked once the event subscription is attached and still active. */
  onReady?: () => void
}

/** Accept only op-0 DISPATCH envelopes with an event type string. */
function isDispatchEnvelope(payload: unknown): payload is QQDispatch {
  if (!payload || typeof payload !== "object") return false
  const env = payload as Record<string, unknown>
  return env.op === 0 && typeof env.t === "string"
}

/** Yields each verified dispatch envelope, journaled ones with their row's id. */
export function startWebhookTransport(opts: WebhookOptions): AsyncGenerator<QQWebhookDispatch> {
  return journaledWebhook({ ...opts, accepts: isDispatchEnvelope })
}
