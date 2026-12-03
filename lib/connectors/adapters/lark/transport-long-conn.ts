/**
 * Lark long-connection transport (TS subscriber).
 *
 * Feishu's long connection speaks a protobuf binary framing over ByteDance's
 * long-conn infra — not the plain-JSON WebSocket an earlier draft assumed. The
 * binary protocol (handshake at `/callback/ws/endpoint`, `pbbp2.Frame` codec,
 * chunk reassembly, gzip, ack, keepalive) lives in Rust
 * (`src-tauri/src/connectors/lark_ws.rs`); this module is the thin TS consumer.
 *
 * It opens the connection via `connectorsLarkWsOpen(adapterId)` (Rust reads
 * appId/appSecret from the keyring), then yields each complete event envelope
 * delivered on `connectors://lark-ws/<handleId>/event`. Rust owns reconnection;
 * the outer loop here only re-opens if Rust signals a terminal `/close` while
 * we haven't been aborted.
 *
 * Yields envelopes with reply correlation kept separately from platform data.
 */

import { connectorListen, type ConnectorUnlistenFn } from "@/lib/connectors/events"
import { reconnectBackoffMs } from "../_shared/reconnect-backoff"
import {
  connectorsLarkCallbackRespond,
  connectorsLarkWsOpen,
  connectorsLarkWsClose,
} from "@/lib/connectors/tauri/commands"
import { loggers } from "@cognia/logging"
import {
  isLarkCardCallbackEnvelope,
  unpackLarkTransportEvent,
  type LarkEventEnvelope,
  type LarkTransportEvent,
} from "./parse"

/** Hard cap on unconsumed inbound transport events buffered in JS memory (A15). */
export const MAX_PENDING_TRANSPORT_EVENTS = 512

export type LarkWsStatusEvent =
  | { state: "connected"; reconnected: boolean; attempt: number }
  | { state: "reconnecting"; attempt: number; reason?: string }

export interface LarkLongConnOptions {
  /** Adapter id — Rust reads appId/appSecret from the keyring to handshake. */
  adapterId: string
  signal: AbortSignal
  /** Backoff base ms for the outer re-open loop; default 1000. */
  _backoffBaseMs?: number
  /**
   * Fast-path handler for interactive card callbacks (F07). Invoked directly
   * on receipt without waiting behind slow ordinary messages in the serial
   * FIFO queue so Rust's 2.5s Feishu callback budget is never starved.
   */
  onCardCallback?: (event: LarkTransportEvent) => void
  /**
   * Lifecycle notifications from Rust's WebSocket loop (`connected` /
   * `reconnecting`, IM04/IM08). When supplied, subscribes to `/status` before
   * opening the handle.
   */
  onStatus?: (status: LarkWsStatusEvent) => void
  /** Override UUID generation in tests. */
  _generateHandleId?: () => string
  /** Override the pending event queue cap in tests (A15). */
  _maxQueueDepth?: number
}

function nackOverflowedTransportEvent(adapterId: string, event: LarkTransportEvent): void {
  if (event.ingestAckId) {
    void connectorsLarkCallbackRespond(event.ingestAckId, { ack: false }).catch(() => {})
  } else if (event.callbackId) {
    void connectorsLarkCallbackRespond(event.callbackId, { _cognia_retry: true }).catch(() => {})
  }
  loggers.network.warn("[lark] ws inbound queue full; NACKed event for retry", {
    adapterId,
    eventId: event.envelope.header?.event_id,
  })
}

function generateHandleUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    const v = c === "x" ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"))
      return
    }
    const tid = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(tid)
      reject(new DOMException("Aborted", "AbortError"))
    })
  })
}

/**
 * Start a Lark long-connection generator that yields LarkEventEnvelopes.
 *
 * Re-opens with back-off if the Rust side reports a terminal close; cleans up
 * the listeners and closes the Rust handle on abort.
 */
export async function* startLarkLongConn(
  opts: LarkLongConnOptions
): AsyncGenerator<LarkTransportEvent> {
  const backoffBaseMs = opts._backoffBaseMs ?? 1000
  const maxQueueDepth = opts._maxQueueDepth ?? MAX_PENDING_TRANSPORT_EVENTS
  let attempts = 0
  let everConnected = false

  while (!opts.signal.aborted) {
    // Pre-allocate the handle UUID and register listeners BEFORE dialing
    // Rust so initial frames or fast terminal closes can never race listener
    // registration (F01).
    const preallocatedHandleId = (opts._generateHandleId ?? generateHandleUuid)()
    let openedHandleId: string | null = null

    // Queue + wake pattern over the event/close Tauri channels.
    const queue: LarkTransportEvent[] = []
    let wakeResolve: (() => void) | null = null
    let ended = false

    const abortHandler = () => {
      ended = true
      wakeResolve?.()
      wakeResolve = null
    }

    const handleInboundPayload = (payload: string) => {
      if (ended || opts.signal.aborted) return
      let unpacked: LarkTransportEvent
      try {
        unpacked = unpackLarkTransportEvent(JSON.parse(payload) as LarkEventEnvelope)
      } catch {
        return
      }
      if (
        opts.onCardCallback &&
        (unpacked.callbackId || isLarkCardCallbackEnvelope(unpacked.envelope))
      ) {
        attempts = 0
        opts.onCardCallback(unpacked)
        return
      }
      if (queue.length >= maxQueueDepth) {
        nackOverflowedTransportEvent(opts.adapterId, unpacked)
        return
      }
      queue.push(unpacked)
      wakeResolve?.()
      wakeResolve = null
    }

    const handleStatusPayload = (status: LarkWsStatusEvent | null | undefined) => {
      if (!opts.onStatus || ended || opts.signal.aborted || !status || typeof status !== "object") {
        return
      }
      if (status.state === "connected") {
        const reconnected = Boolean(status.reconnected || everConnected)
        everConnected = true
        attempts = 0
        opts.onStatus({
          state: "connected",
          reconnected,
          attempt: typeof status.attempt === "number" ? status.attempt : 0,
        })
      } else if (status.state === "reconnecting") {
        opts.onStatus({
          state: "reconnecting",
          attempt: typeof status.attempt === "number" ? status.attempt : 1,
          reason: typeof status.reason === "string" ? status.reason : undefined,
        })
      }
    }

    let unlistenEvent: ConnectorUnlistenFn | undefined
    let unlistenClose: ConnectorUnlistenFn | undefined
    let unlistenStatus: ConnectorUnlistenFn | undefined
    let openFailed = false
    let openError: string | undefined

    try {
      unlistenEvent = await connectorListen<string>(
        `connectors://lark-ws/${preallocatedHandleId}/event`,
        (event) => handleInboundPayload(event.payload)
      )

      unlistenClose = await connectorListen<void>(
        `connectors://lark-ws/${preallocatedHandleId}/close`,
        () => {
          ended = true
          wakeResolve?.()
          wakeResolve = null
        }
      )

      if (opts.onStatus) {
        unlistenStatus = await connectorListen<LarkWsStatusEvent>(
          `connectors://lark-ws/${preallocatedHandleId}/status`,
          (event) => handleStatusPayload(event.payload)
        )
      }

      if (opts.signal.aborted) return

      try {
        openedHandleId = await connectorsLarkWsOpen(opts.adapterId, preallocatedHandleId)
        loggers.network.info("[lark] ws handle opened", {
          adapterId: opts.adapterId,
          handleId: openedHandleId,
        })
      } catch (err) {
        openFailed = true
        openError = err instanceof Error ? err.message : String(err)
        if (opts.signal.aborted) return
        attempts += 1
        const backoff = reconnectBackoffMs(backoffBaseMs, attempts)
        // Previously swallowed — surface the open failure so a non-connecting
        // bot is diagnosable instead of silently retrying forever.
        loggers.network.warn("[lark] ws open failed, backing off", {
          adapterId: opts.adapterId,
          attempts,
          backoffMs: backoff,
          error: openError,
        })
      }

      if (!openFailed && !opts.signal.aborted) {
        // Fallback compatibility when a mock returns a different handleId than
        // the preallocated one: keep the original listeners and also attach to
        // the returned handleId if distinct.
        if (openedHandleId && openedHandleId !== preallocatedHandleId) {
          const prevEvent = unlistenEvent
          const prevClose = unlistenClose
          const prevStatus = unlistenStatus
          const extraEvent = await connectorListen<string>(
            `connectors://lark-ws/${openedHandleId}/event`,
            (event) => handleInboundPayload(event.payload)
          )
          const extraClose = await connectorListen<void>(
            `connectors://lark-ws/${openedHandleId}/close`,
            () => {
              ended = true
              wakeResolve?.()
              wakeResolve = null
            }
          )
          const extraStatus = opts.onStatus
            ? await connectorListen<LarkWsStatusEvent>(
                `connectors://lark-ws/${openedHandleId}/status`,
                (event) => handleStatusPayload(event.payload)
              )
            : undefined
          unlistenEvent = () => {
            prevEvent?.()
            extraEvent()
          }
          unlistenClose = () => {
            prevClose?.()
            extraClose()
          }
          if (extraStatus) {
            unlistenStatus = () => {
              prevStatus?.()
              extraStatus()
            }
          }
        }

        opts.signal.addEventListener("abort", abortHandler)

        while ((!ended || queue.length > 0) && !opts.signal.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((r) => {
              wakeResolve = r
            })
          }
          while (queue.length > 0 && !opts.signal.aborted) {
            attempts = 0 // reset backoff on successful data
            yield queue.shift()!
          }
        }
      }
    } finally {
      opts.signal.removeEventListener("abort", abortHandler)
      unlistenEvent?.()
      unlistenClose?.()
      unlistenStatus?.()
      // Always release the Rust handle if open succeeded.
      if (openedHandleId) {
        void connectorsLarkWsClose(openedHandleId).catch(() => {})
      }
    }

    if (opts.signal.aborted) return

    // Rust reported a terminal close or open failed without an abort — re-open after back-off.
    if (!openFailed) {
      attempts += 1
    }
    opts.onStatus?.({
      state: "reconnecting",
      attempt: attempts,
      reason: openFailed ? openError : "connection closed",
    })
    const backoff = reconnectBackoffMs(backoffBaseMs, attempts)
    try {
      await delay(backoff, opts.signal)
    } catch {
      return
    }
  }
}
