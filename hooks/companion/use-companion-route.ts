"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { transport } from "@/lib/tauri"
import { onTransportChange } from "@/lib/tauri/transport-instance"
import type { CompanionDirectRoute, TransportTier } from "@/lib/tauri/transport-companion"

/** How this client reaches its paired Host right now (ADR-0021, ADR-0170). */
export interface CompanionRoute {
  /** The open carrier, or `null` when the active transport is not a companion transport. */
  tier: TransportTier | null
  /**
   * Whether this build can use the Host's direct route, as the call path
   * decides it. `null` until the transport answers, or when the active
   * transport is not a companion transport.
   */
  direct: CompanionDirectRoute | null
  /**
   * Independent direct-route verdict for the WebSocket live event stream (F4).
   * `null` when the transport does not expose an independent WS verdict.
   */
  eventsDirect?: CompanionDirectRoute | null
  /** Ask the transport again, e.g. after the person refreshed the status. */
  refresh: () => void
}

interface RouteSource {
  onTierChange?: (handler: (tier: TransportTier) => void) => () => void
  getDirectRoute?: () => Promise<CompanionDirectRoute>
  getEventStreamDirectRoute?: () => CompanionDirectRoute
}

const UNKNOWN = { tier: null, direct: null, eventsDirect: null } as const

/**
 * Follow the active companion transport's tier and direct-route verdict.
 *
 * Pairing replaces the transport singleton, so the subscription re-binds on
 * every swap; a binding taken at mount would keep reporting the replaced
 * instance. Answers from a replaced instance are dropped.
 */
export function useCompanionRoute(enabled = true): CompanionRoute {
  const [route, setRoute] = useState<Omit<CompanionRoute, "refresh">>(UNKNOWN)
  const refreshRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    if (!enabled) return
    let detach: (() => void) | undefined
    let generation = 0

    const askDirect = (source: RouteSource, at: number) => {
      if (typeof source.getEventStreamDirectRoute === "function") {
        const eventsDirect = source.getEventStreamDirectRoute()
        setRoute((prev) => (prev.eventsDirect === eventsDirect ? prev : { ...prev, eventsDirect }))
      }
      if (typeof source.getDirectRoute !== "function") return
      source.getDirectRoute().then(
        (direct) => {
          if (at !== generation) return
          setRoute((prev) => (prev.direct === direct ? prev : { ...prev, direct }))
        },
        () => {
          // An unanswerable question is not a verdict: show nothing rather
          // than a route the transport never confirmed.
          if (at !== generation) return
          setRoute((prev) => (prev.direct === null ? prev : { ...prev, direct: null }))
        }
      )
    }

    const bind = () => {
      detach?.()
      detach = undefined
      generation += 1
      const at = generation
      const source = transport as unknown as RouteSource
      setRoute(UNKNOWN)
      refreshRef.current = () => askDirect(source, at)
      if (typeof source.onTierChange !== "function") return
      // `onTierChange` seeds the listener with the current tier, so the first
      // verdict is asked for here as well.
      detach = source.onTierChange((tier) => {
        if (at !== generation) return
        setRoute((prev) => (prev.tier === tier ? prev : { ...prev, tier }))
        askDirect(source, at)
      })
    }

    bind()
    const unwatch = onTransportChange(bind)
    return () => {
      generation += 1
      refreshRef.current = () => undefined
      unwatch()
      detach?.()
    }
  }, [enabled])

  const refresh = useCallback(() => refreshRef.current(), [])
  return { ...route, refresh }
}
