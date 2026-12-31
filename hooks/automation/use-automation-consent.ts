"use client"

/**
 * Automation HITL consent stream (transport-agnostic).
 *
 * The queue itself (subscribe, dedupe, expiry, answer) is
 * `lib/automation/consent-stream.ts`. This adds what a card needs: the countdown,
 * the switch to another host, and hiding what another window answers.
 *
 * `transport.subscribe` / `transport.call` route over Tauri IPC on desktop and
 * the companion WS / `/api/_rpc/*` on mobile, so this hook is platform
 * neutral. Both consent surfaces run on it: the desktop `<ConsentOverlay>`
 * (`components/automation/consent-overlay.tsx`) and the mobile
 * `<MobileConsentSheet>`. They used to hold two copies of this queue, which had
 * already drifted (only the overlay's copy forwarded `commandDetail`).
 *
 * Pass `enabled: false` to skip the subscription entirely (e.g. an observe-only
 * device that may not resolve consent).
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import { transport } from "@/lib/tauri"
import { onTransportChange } from "@/lib/tauri/transport-instance"
import {
  getActiveRemoteTransport,
  subscribeActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import {
  openConsentStream,
  type ConsentStream,
  type PendingConsent,
} from "@/lib/automation/consent-stream"
import {
  getConsentRoutingVersion,
  isConsentRoutedElsewhere,
  subscribeConsentRouting,
} from "@/lib/automation/consent-routing"

function consentSource() {
  return getActiveRemoteTransport() ?? transport
}

function subscribeConsentSource(listener: () => void) {
  const offTransport = onTransportChange(listener)
  const offRemote = subscribeActiveRemoteTransport(listener)
  return () => {
    offTransport()
    offRemote()
  }
}

export interface AutomationConsentStream {
  /** Queued prompts awaiting a decision, oldest first. */
  queue: PendingConsent[]
  /** Monotonic clock (ms) so a consumer can render the auto-reject countdown. */
  now: number
  /** The prompts come from another computer than the one this window runs on. */
  remoteHost: boolean
  respond: ConsentStream["respond"]
}

export function useAutomationConsent({
  enabled,
  honorRouting = false,
}: {
  enabled: boolean
  /**
   * Hide prompts another window has claimed or already answered
   * (`lib/automation/consent-routing.ts`). The main desktop overlay sets it;
   * the claim is only ever taken in the main window's runtime.
   */
  honorRouting?: boolean
}): AutomationConsentStream {
  const source = useSyncExternalStore(subscribeConsentSource, consentSource, consentSource)
  const binding = useMemo(() => ({ source, enabled }), [source, enabled])
  const open = useRef<{ binding: typeof binding; stream: ConsentStream } | null>(null)
  const [state, setState] = useState<{ binding: typeof binding | null; queue: PendingConsent[] }>({
    binding: null,
    queue: [],
  })
  const queue = enabled && state.binding === binding ? state.queue : []
  const routingVersion = useSyncExternalStore(
    subscribeConsentRouting,
    getConsentRoutingVersion,
    getConsentRoutingVersion
  )
  const [now, setNow] = useState<number>(() => Date.now())

  useEffect(() => {
    if (!enabled) return
    const stream = openConsentStream({
      source,
      isCurrent: () => consentSource() === source,
      onQueue: (queue) => {
        setNow(Date.now())
        setState({ binding, queue })
      },
    })
    open.current = { binding, stream }
    return () => {
      stream.close()
      if (open.current?.stream === stream) open.current = null
    }
  }, [enabled, source, binding])

  // 0.5s tick drives the countdown + drops expired prompts inline. The Rust
  // broker enforces the real timeout (`AutomationSettings.consentTimeoutMs`,
  // echoed on each frame as `timeoutMs`) — this is UI tidy-up only.
  useEffect(() => {
    if (queue.length === 0) return
    const id = window.setInterval(() => {
      const ts = Date.now()
      setNow(ts)
      open.current?.stream.sweep(ts)
    }, 500)
    return () => window.clearInterval(id)
  }, [queue.length, binding])

  const respond = useCallback<ConsentStream["respond"]>(
    // A card of the host before this one answers nothing.
    async (...answer) =>
      open.current?.binding === binding ? open.current.stream.respond(...answer) : "gone",
    [binding]
  )

  const visible = useMemo(
    () => (honorRouting ? queue.filter((prompt) => !isConsentRoutedElsewhere(prompt)) : queue),
    // `routingVersion` is the external store's snapshot: a claim or a settle
    // elsewhere must re-filter even though `queue` did not change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [honorRouting, queue, routingVersion]
  )

  return { queue: visible, now, remoteHost: source !== transport, respond }
}
