/**
 * Lark webhook transport (TS subscriber) — Task 84.
 *
 * Subscribes to the Tauri event channel `connectors://webhook/<adapterId>`.
 * The Rust side handles AES-CBC decrypt + verification-token check (Task 87)
 * and emits the already-verified + decrypted body on this event channel.
 *
 * GAP: the `url_verification` challenge echo (Lark's endpoint handshake)
 * must be answered by the Rust webhook receiver before events reach this
 * channel — it is handled on the Rust side, not here.
 *
 * Yields each LarkEventEnvelope as it arrives; stops cleanly when signal fires.
 */

import { connectorListen as listen } from "@/lib/connectors/events"
import { connectorsLarkCallbackRespond } from "@/lib/connectors/tauri/commands"
import { loggers } from "@cognia/logging"
import {
  isLarkCardCallbackEnvelope,
  unpackLarkTransportEvent,
  type LarkEventEnvelope,
  type LarkTransportEvent,
} from "./parse"
import { MAX_PENDING_TRANSPORT_EVENTS } from "./transport-long-conn"

export interface LarkWebhookOptions {
  adapterId: string
  signal: AbortSignal
  /**
   * Fast-path handler for interactive card callbacks (F07) so card clicks
   * never wait behind slow ordinary inbound messages.
   */
  onCardCallback?: (event: LarkTransportEvent) => void
  /** Override the pending event queue cap in tests (A15). */
  _maxQueueDepth?: number
}

/**
 * Subscribe to the Tauri event channel for this adapter's webhook and yield
 * each LarkEventEnvelope. Cleans up the listener on abort.
 */
export async function* startLarkWebhookTransport(
  opts: LarkWebhookOptions
): AsyncGenerator<LarkTransportEvent> {
  if (opts.signal.aborted) return
  const eventName = `connectors://webhook/${opts.adapterId}`
  const maxQueueDepth = opts._maxQueueDepth ?? MAX_PENDING_TRANSPORT_EVENTS

  const queue: LarkTransportEvent[] = []
  let resolve: (() => void) | null = null
  let done = false

  const unlisten = await listen<LarkEventEnvelope>(eventName, (event) => {
    if (done) return
    const unpacked = unpackLarkTransportEvent(event.payload)
    if (
      opts.onCardCallback &&
      (unpacked.callbackId || isLarkCardCallbackEnvelope(unpacked.envelope))
    ) {
      opts.onCardCallback(unpacked)
      return
    }
    if (queue.length >= maxQueueDepth) {
      if (unpacked.ingestAckId) {
        void connectorsLarkCallbackRespond(unpacked.ingestAckId, { ack: false }).catch(() => {})
      } else if (unpacked.callbackId) {
        void connectorsLarkCallbackRespond(unpacked.callbackId, { _cognia_retry: true }).catch(
          () => {}
        )
      }
      loggers.network.warn("[lark] webhook inbound queue full; NACKed event for retry", {
        adapterId: opts.adapterId,
        eventId: unpacked.envelope.header?.event_id,
      })
      return
    }
    queue.push(unpacked)
    resolve?.()
    resolve = null
  })

  // Clean up on abort
  const onAbort = () => {
    if (done) return
    done = true
    unlisten()
    resolve?.()
    resolve = null
  }
  opts.signal.addEventListener("abort", onAbort, { once: true })
  // Registration can settle after cancellation; an already-aborted signal
  // does not dispatch another event when its listener is attached.
  if (opts.signal.aborted) onAbort()

  try {
    while (!done || queue.length > 0) {
      if (queue.length > 0) {
        yield queue.shift()!
      } else {
        // Wait for next event or abort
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
