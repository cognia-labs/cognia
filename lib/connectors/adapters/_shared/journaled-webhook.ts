/**
 * Webhook deliveries that the native host writes to its encrypted ingress
 * journal before it answers the platform. The live event is only a wakeup: what
 * the platform was told is received stays in the journal until this side has
 * taken it in, so a restart in between loses nothing (QQ-04, C10).
 *
 * A live event without a journal id is delivered as it is.
 */

import { connectorListen as listen } from "@/lib/connectors/events"
import {
  connectorsWebhookInboundAck,
  connectorsWebhookInboundClaim,
  connectorsWebhookInboundList,
  type PendingWebhookInbound,
} from "@/lib/connectors/tauri/commands"
import { untilTaken } from "./hand-over"

export type Journaled<T> = T & {
  __cogniaIngressId?: string
  __cogniaIngressAdmitted?: boolean
}

export interface JournaledWebhookOptions<T> {
  adapterId: string
  signal: AbortSignal
  /** Whether a payload is one this adapter handles; others are discarded. */
  accepts: (payload: unknown) => payload is T
  /** Invoked once the event subscription is attached and still active. */
  onReady?: () => void
}

function wakeupIngressId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null
  const id = (payload as Record<string, unknown>).__cogniaIngressId
  return typeof id === "string" && id.length > 0 ? id : null
}

function parseJournalRow<T>(
  row: PendingWebhookInbound,
  accepts: (payload: unknown) => payload is T
): Journaled<T> | null {
  try {
    const parsed = JSON.parse(row.payload) as unknown
    if (!accepts(parsed)) return null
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
 * Subscribes to this adapter's webhook channel, reconciles the journal and
 * yields each delivery in the order it was received. Cleans up the listener and
 * timers on abort.
 */
export async function* journaledWebhook<T extends object>(
  opts: JournaledWebhookOptions<T>
): AsyncGenerator<Journaled<T>> {
  if (opts.signal.aborted) return
  const eventName = `connectors://webhook/${opts.adapterId}`

  const queue: Journaled<T>[] = []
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

  const enqueue = (dispatch: Journaled<T>) => {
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
    // journal for replay on next start. Preserve already-queued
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
      // No journal id: there is nothing to reconcile, deliver it directly.
      if (!opts.accepts(event.payload)) return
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
          const unjournaled = queue.splice(0).filter((item) => !item.__cogniaIngressId)
          queuedIds.clear()
          for (const row of Array.isArray(pending) ? pending : []) {
            const parsed = parseJournalRow(row, opts.accepts)
            if (parsed) {
              enqueue(parsed)
            } else {
              // Discard corrupted or foreign journal entries so they never wedge the queue.
              await connectorsWebhookInboundAck(opts.adapterId, row.id).catch(() => undefined)
            }
          }
          for (const item of unjournaled) enqueue(item)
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

/** A journaled delivery while it is taken in. */
export interface JournalClaim {
  /**
   * Takes the delivery over from the journal, so a credential change no longer
   * discards it. `false` when it has been discarded already.
   */
  claim(): Promise<boolean>
  /** It was taken over earlier, before a restart or a failed attempt. */
  readonly claimed: boolean
}

/**
 * Takes one journaled delivery in and releases its row. `take` is repeated until
 * it goes through; it answers `"dropped"` to leave the row to the next start.
 * Resolves `true` once the delivery is taken in and its row released.
 */
export async function takeFromJournal(options: {
  adapterId: string
  ingressId: string
  claimed: boolean
  signal: AbortSignal
  take: (claim: JournalClaim) => Promise<"accepted" | "dropped">
  onFailure: () => void
}): Promise<boolean> {
  const { adapterId, ingressId, signal } = options
  let claimed = options.claimed
  let taken = false
  let released = false
  const claim: JournalClaim = {
    get claimed() {
      return claimed
    },
    async claim() {
      claimed ||= await connectorsWebhookInboundClaim(adapterId, ingressId)
      return claimed
    },
  }
  await untilTaken(
    signal,
    async () => {
      if (!taken) {
        const rows = await connectorsWebhookInboundList(adapterId)
        const retained = Array.isArray(rows) ? rows.find((row) => row.id === ingressId) : undefined
        if (!retained || signal.aborted) return
        claimed ||= retained.admitted === true
        if ((await options.take(claim)) === "dropped" || signal.aborted) return
        taken = true
      }
      await connectorsWebhookInboundAck(adapterId, ingressId)
      released = !signal.aborted
    },
    options.onFailure
  )
  return released
}
