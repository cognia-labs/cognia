/**
 * QQ Official Bot webhook transport (TS subscriber).
 *
 * QQ is deprecating the WebSocket gateway for official bots; webhook mode
 * receives the same DISPATCH envelopes over an inbound HTTPS callback
 * instead. The Rust webhook route (`axum_app.rs::qq_official_webhook_handler`)
 * verifies the seeded-Ed25519 signature (`X-Signature-Ed25519` over
 * `timestamp ++ body`), answers the op-13 URL-validation challenge IN-BAND
 * (op 13 never reaches TS), durably persists every verified op-0 envelope into
 * the encrypted webhook ingress journal BEFORE ACKing with `{"op":12,"d":0}`,
 * and emits a live wakeup on `connectors://webhook/<adapterId>` (QQ-04).
 *
 * This transport reconciles the durable journal with live wakeups and yields
 * `QQWebhookDispatch` values so `index.ts` can claim, durably accept into the
 * bus, and acknowledge each occurrence — while remaining backwards-compatible
 * with legacy unjournaled live events.
 */

import { connectorListen as listen } from "@/lib/connectors/events"
import {
  connectorsWebhookInboundAck,
  connectorsWebhookInboundList,
  type PendingWebhookInbound,
} from "@/lib/connectors/tauri/commands"
import type { QQDispatch } from "./parse"

export type QQWebhookDispatch = QQDispatch & {
  __cogniaIngressId?: string
  __cogniaIngressAdmitted?: boolean
}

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

function wakeupIngressId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null
  const id = (payload as Record<string, unknown>).__cogniaIngressId
  return typeof id === "string" && id.length > 0 ? id : null
}

function parseJournalRow(row: PendingWebhookInbound): QQWebhookDispatch | null {
  try {
    const parsed = JSON.parse(row.payload) as unknown
    if (!isDispatchEnvelope(parsed)) return null
    return {
      ...parsed,
      __cogniaIngressId: row.id,
      __cogniaIngressAdmitted: row.admitted === true,
    }
  } catch {
    return null
  }
}

function isUnsupportedJournalError(err: unknown): boolean {
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    message.includes("unknown command") ||
    message.includes("not found") ||
    message.includes("not allowed") ||
    message.includes("unsupported")
  )
}

/**
 * Subscribe to the Tauri event channel for this adapter's webhook, reconcile
 * the durable pre-ACK ingress journal, and yield each verified dispatch
 * envelope. Cleans up the listener and timers on abort.
 */
export async function* startWebhookTransport(
  opts: WebhookOptions
): AsyncGenerator<QQWebhookDispatch> {
  if (opts.signal.aborted) return
  const eventName = `connectors://webhook/${opts.adapterId}`

  const queue: QQWebhookDispatch[] = []
  const queuedIds = new Set<string>()
  let resolve: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let done = false
  let unlisten: (() => void) | undefined
  let durableEnabled = true
  let recovering = true
  let retryDelay = 250
  let nextReconcileAt = 0
  let notificationVersion = 0
  const notifications = new Map<string, number>()
  let reconcileRequested = true

  const wake = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    resolve?.()
    resolve = null
  }

  const enqueue = (dispatch: QQWebhookDispatch) => {
    if (done || opts.signal.aborted) return
    const id = dispatch.__cogniaIngressId
    if (id) {
      if (queuedIds.has(id)) return
      queuedIds.add(id)
    }
    queue.push(dispatch)
    wake()
  }

  const onAbort = () => {
    if (done) return
    done = true
    // Drop durable entries on abort — they remain persisted in the native
    // journal for replay on next start. Preserve already-queued legacy
    // unjournaled envelopes so in-flight draining stays lossless.
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].__cogniaIngressId) queue.splice(i, 1)
    }
    queuedIds.clear()
    unlisten?.()
    unlisten = undefined
    wake()
  }

  opts.signal.addEventListener("abort", onAbort, { once: true })

  try {
    // Subscribe BEFORE reading the journal so an arrival between subscribe
    // and the first snapshot cannot be missed.
    const registeredUnlisten = await listen<unknown>(eventName, (event) => {
      if (done) return
      const ingressId = wakeupIngressId(event.payload)
      if (ingressId) {
        durableEnabled = true
        notificationVersion++
        notifications.set(ingressId, notificationVersion)
        reconcileRequested = true
        if (!recovering) nextReconcileAt = 0
        wake()
        return
      }
      // Legacy/unjournaled live event (or unit-test fixture): deliver directly.
      if (!isDispatchEnvelope(event.payload)) return
      enqueue(event.payload)
    })

    // Registration can settle after cancellation: onAbort may already have run
    // before `registeredUnlisten` was returned, so always dispose it directly.
    if (opts.signal.aborted || done) {
      registeredUnlisten()
      onAbort()
      return
    }
    unlisten = registeredUnlisten
    opts.onReady?.()

    while (!done || queue.length > 0) {
      if (
        !done &&
        durableEnabled &&
        (recovering || reconcileRequested || queue.length === 0) &&
        Date.now() >= nextReconcileAt
      ) {
        try {
          const version = notificationVersion
          const pending = await connectorsWebhookInboundList(opts.adapterId)
          if (opts.signal.aborted) continue
          const legacy = queue.splice(0).filter((item) => !item.__cogniaIngressId)
          queuedIds.clear()
          for (const row of Array.isArray(pending) ? pending : []) {
            const parsed = parseJournalRow(row)
            if (parsed) {
              enqueue(parsed)
            } else {
              // Discard corrupted/non-dispatch journal entries so they never wedge the queue.
              await connectorsWebhookInboundAck(opts.adapterId, row.id).catch(() => undefined)
            }
          }
          for (const item of legacy) enqueue(item)
          recovering = false
          for (const [id, notifiedAt] of notifications) {
            if (notifiedAt <= version || queuedIds.has(id)) notifications.delete(id)
          }
          reconcileRequested = notifications.size > 0
          retryDelay = 250
          nextReconcileAt = Date.now() + (reconcileRequested ? 0 : 30_000)
        } catch (err) {
          if (opts.signal.aborted) continue
          if (isUnsupportedJournalError(err)) {
            durableEnabled = false
            recovering = false
            reconcileRequested = false
          } else {
            recovering = true
            nextReconcileAt = Date.now() + retryDelay
            retryDelay = Math.min(retryDelay * 2, 30_000)
          }
        }
      }

      if (queue.length > 0 && (!recovering || !queue[0].__cogniaIngressId)) {
        const delivery = queue.shift()!
        yield delivery
        if (delivery.__cogniaIngressId) queuedIds.delete(delivery.__cogniaIngressId)
      } else if (done) {
        break
      } else {
        await new Promise<void>((r) => {
          resolve = r
          if (durableEnabled) {
            timer = setTimeout(wake, Math.max(1, nextReconcileAt - Date.now()))
          }
        })
      }
    }
  } finally {
    opts.signal.removeEventListener("abort", onAbort)
    if (!done) {
      done = true
      unlisten?.()
      unlisten = undefined
    }
    wake()
  }
}
