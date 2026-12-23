"use client"

/**
 * This machine's public address, kept current while `enabled`.
 *
 * The lookup ends with the component, the switch, and the proxy configuration
 * or connection it was made for; after such a change it runs again.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { fetchIpInfo, onIpInfoReset, type IpInfoResult } from "@/lib/network/ip-info"

export interface EgressIp {
  result: IpInfoResult | null
  loading: boolean
  /** Ask again, keeping the current answer on screen meanwhile. */
  refresh: () => void
}

export function useEgressIp({
  enabled,
  bypassProxy = false,
}: {
  enabled: boolean
  /** Go around the proxy. Only after the user asked for it: it shows their own address. */
  bypassProxy?: boolean
}): EgressIp {
  const [answer, setAnswer] = useState<IpInfoResult | null>(null)
  const [asking, setAsking] = useState(false)
  const lookup = useRef<AbortController | null>(null)

  const ask = useCallback(
    (forceRefresh: boolean) => {
      lookup.current?.abort()
      const own = new AbortController()
      lookup.current = own
      void fetchIpInfo({ bypassProxy, forceRefresh, signal: own.signal }).then((next) => {
        if (own.signal.aborted) return
        setAnswer(next)
        setAsking(false)
      })
    },
    [bypassProxy]
  )

  useEffect(() => {
    if (!enabled) return
    ask(false)
    const stop = onIpInfoReset(() => {
      // The answer on screen is about another network.
      setAnswer(null)
      ask(true)
    })
    return () => {
      stop()
      lookup.current?.abort()
    }
  }, [enabled, ask])

  const refresh = useCallback(() => {
    setAsking(true)
    ask(true)
  }, [ask])

  return {
    result: enabled ? answer : null,
    loading: enabled && (asking || answer === null),
    refresh,
  }
}
