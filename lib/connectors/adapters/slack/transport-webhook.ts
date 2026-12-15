/**
 * Slack Events-API webhook transport (TS subscriber).
 *
 * Subscribes to the Tauri event channel `connectors://webhook/<adapterId>`.
 * The Rust side (`src-tauri/src/connectors/axum_app.rs::verify_slack`) verifies
 * the HMAC-SHA256 (v0) signature + timestamp window, then emits the parsed
 * JSON body on this channel. This generator yields each envelope until
 * `signal` aborts.
 *
 * Mirrors `lark/transport-webhook.ts` — same lifecycle: listen → push to
 * queue → consumer drains → unlisten on abort.
 */

import { connectorListen as listen } from "@/lib/connectors/events"
import { connectorsLarkCallbackRespond } from "@/lib/connectors/tauri/commands"
import type { SlackEventEnvelope } from "./parse"

export interface SlackWebhookOptions {
  adapterId: string
  signal: AbortSignal
}

export async function* startSlackWebhookTransport(
  opts: SlackWebhookOptions
): AsyncGenerator<SlackEventEnvelope, void, boolean | undefined> {
  if (opts.signal.aborted) return
  const eventName = `connectors://webhook/${opts.adapterId}`

  const queue: Array<SlackEventEnvelope & { _cognia_ingest_ack_id?: string }> = []
  let resolve: (() => void) | null = null
  let done = false

  const unlisten = await listen<SlackEventEnvelope>(eventName, (event) => {
    if (done) return
    queue.push(event.payload)
    resolve?.()
    resolve = null
  })

  const onAbort = () => {
    if (done) return
    done = true
    unlisten()
    resolve?.()
    resolve = null
  }
  opts.signal.addEventListener("abort", onAbort, { once: true })
  // Registration may settle after cancellation, which does not replay abort.
  if (opts.signal.aborted) onAbort()

  try {
    while (!done || queue.length > 0) {
      if (queue.length > 0) {
        const { _cognia_ingest_ack_id: id, ...envelope } = queue.shift()!
        let accepted = false
        try {
          accepted = (yield envelope) !== false
        } finally {
          if (id) await connectorsLarkCallbackRespond(id, { ack: accepted })
        }
      } else {
        await new Promise<void>((r) => {
          resolve = r
        })
      }
    }
  } finally {
    opts.signal.removeEventListener("abort", onAbort)
    if (!done) {
      unlisten()
    }
  }
}
