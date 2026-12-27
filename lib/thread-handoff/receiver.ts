/**
 * The one state behind "this phone can take over a conversation" (ADR-0103).
 *
 * A phone that runs on its own keeps the pairing it once made, and that pairing
 * is all a handoff needs: the phone stays the owner of its chats and never
 * mirrors the Host. While the receiver is open the phone listens for offers and
 * tells the Host so; while it is closed it does neither. Three separate checks
 * used to stand for this (a mount-time subscription, a capability filter and the
 * boot path), and a phone paired for the first time satisfied none of them.
 */

import { createCapabilityReport } from "@/lib/companion/capability-reporter"
import type { PlaneHealthSource } from "@/lib/companion/host-link"
import type { Transport } from "@/lib/tauri/transport-types"
import { loggers } from "@cognia/logging"

import { THREAD_HANDOFF_OFFER_CHANNEL, type ThreadHandoffOfferFrame } from "./orchestrator"
import { settleInboundThreadHandoffs } from "./standalone-receiver"

const log = loggers.sync

export interface ThreadHandoffReceiver {
  /** The id the Host issued this phone; offers name their target by it. */
  deviceId: string
  /** Hear the offers. One that nobody hears is sent again by the Host. */
  onOffer(handler: (frame: ThreadHandoffOfferFrame) => void): () => void
}

export interface ThreadHandoffReceiverDeps {
  transport: Pick<Transport, "call" | "subscribe">
  planes: PlaneHealthSource
  deviceId: string
  settle?: () => Promise<unknown>
}

let current: ThreadHandoffReceiver | null = null
const listeners = new Set<() => void>()

function publish(next: ThreadHandoffReceiver | null): void {
  current = next
  for (const listener of [...listeners]) listener()
}

export function getThreadHandoffReceiver(): ThreadHandoffReceiver | null {
  return current
}

export function subscribeThreadHandoffReceiver(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Start receiving. The returned teardown stops the listening and the claim together. */
export function openThreadHandoffReceiver({
  transport,
  planes,
  deviceId,
  settle = settleInboundThreadHandoffs,
}: ThreadHandoffReceiverDeps): () => void {
  const handlers = new Set<(frame: ThreadHandoffOfferFrame) => void>()
  const receiver: ThreadHandoffReceiver = {
    deviceId,
    onOffer(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  }
  const report = createCapabilityReport({
    call: (name, args) => transport.call(name, args),
    receivesHandoffs: true,
  })
  const stopListening = transport.subscribe<ThreadHandoffOfferFrame>(
    THREAD_HANDOFF_OFFER_CHANNEL,
    (frame) => {
      for (const handler of [...handlers]) handler(frame)
    }
  )
  // Offers come over the event stream, so its arrival is what makes the claim
  // true. Nothing else on such a phone calls the Host to find out that it answers.
  let listening = false
  const attend = (events: string) => {
    const wasListening = listening
    listening = events === "ready"
    if (!listening || wasListening) return
    void report()
    void settle().catch((error) => {
      log.warn("thread handoff: could not compare open handoffs with the Host", {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }
  const stopWatching = planes.onPlaneHealthChange((health) => attend(health.events))
  attend(planes.getPlaneHealth().events)
  publish(receiver)
  return () => {
    stopWatching()
    stopListening()
    handlers.clear()
    if (current === receiver) publish(null)
  }
}
