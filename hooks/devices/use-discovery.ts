"use client"

/**
 * "Other tools" of one Host (ADR-0279): what is there, and what each source
 * answered. Read when the page opens and when someone asks, never on a timer.
 */

import { useLocale } from "next-intl"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { readKeyOf, type ReadState, type ReadStates } from "@/lib/devices/discovery-view"
import {
  readDiscovery,
  readDiscoveryRecordsOf,
  type DiscoveryHostRef,
} from "@/lib/plugin/discovery/client"
import type {
  DiscoveryOverview,
  DiscoveryRead,
  DiscoverySource,
} from "@/lib/plugin/discovery/protocol"
import { usePluginStore } from "@/stores/plugin-runtime"

export interface DiscoveryOverviewState {
  /** `null` until the Host has answered, and on a Host that cannot. */
  overview: DiscoveryOverview | null
  reload: () => void
}

/** The plugins of this window that name an endpoint, as one comparable text. */
function useEndpointPlugins(enabled: boolean): string {
  return usePluginStore((state) =>
    enabled
      ? Object.values(state.plugins)
          .filter(
            ({ status, manifest }) =>
              (status === "enabled" || status === "suspended") && manifest.endpoints?.length
          )
          .map(({ manifest }) => `${manifest.id}@${manifest.version}`)
          .sort()
          .join()
      : ""
  )
}

/** `undefined`: this row has no Host that can be asked. */
export function useDiscoveryOverview(host: DiscoveryHostRef | undefined): DiscoveryOverviewState {
  const locale = useLocale()
  // The page can be open before the plugins of this desktop have started.
  const plugins = useEndpointPlugins(host === null)
  const [asked, setAsked] = useState(0)
  const [state, setState] = useState<{
    host: DiscoveryHostRef | undefined
    overview: DiscoveryOverview | null
  }>({ host, overview: null })

  useEffect(() => {
    if (host === undefined) return
    let current = true
    readDiscovery(host, { op: "overview", locale }).then(
      (overview) => current && setState({ host, overview }),
      // Not reachable, or it refused: there is no section to show then.
      () => current && setState((held) => (held.host === host ? held : { host, overview: null }))
    )
    return () => {
      current = false
    }
  }, [asked, host, locale, plugins])

  const reload = useCallback(() => setAsked((count) => count + 1), [])
  return { overview: host !== undefined && state.host === host ? state.overview : null, reload }
}

export interface DiscoveryReads {
  states: ReadStates
  /** Read a source again now, without what the Host remembers. */
  refresh: (source: DiscoverySource) => void
  refreshAll: () => void
  /** Start one read that waits for a click. */
  start: (source: DiscoverySource, read: DiscoveryRead) => void
}

const automatic = (source: DiscoverySource) =>
  source.state === "ready" ? source.reads.filter((read) => !read.contactsOtherMachines) : []

export function useDiscoveryReads(
  host: DiscoveryHostRef,
  overview: DiscoveryOverview | null,
  load = readDiscoveryRecordsOf
): DiscoveryReads {
  const locale = useLocale()
  const [states, setStates] = useState<ReadonlyMap<string, ReadState>>(() => new Map())
  const page = useRef<AbortController | null>(null)
  /** Only the newest read of a key may land. */
  const newest = useRef(new Map<string, symbol>())

  const run = useCallback(
    async (source: DiscoverySource, read: DiscoveryRead, refresh: boolean, signal: AbortSignal) => {
      const key = readKeyOf(source, read)
      const ticket = Symbol(key)
      newest.current.set(key, ticket)
      const put = (next: (held: ReadState | undefined) => ReadState) => {
        if (newest.current.get(key) !== ticket) return
        setStates((all) => new Map(all).set(key, next(all.get(key))))
      }
      put((held) => ({ ...held, loading: true, failed: false }))
      try {
        const answer = await load(
          host,
          {
            pluginId: source.pluginId,
            endpointId: source.endpointId,
            sourceId: read.sourceId,
            readId: read.readId,
          },
          { locale, refresh, signal }
        )
        put(() => ({ loading: false, answer }))
      } catch {
        put((held) => ({ ...held, loading: false, failed: !signal.aborted }))
      }
    },
    [host, load, locale]
  )

  useEffect(() => {
    const controller = new AbortController()
    page.current = controller
    const tickets = newest.current
    return () => {
      controller.abort()
      tickets.clear()
      page.current = null
    }
  }, [host])

  const signalNow = () => page.current?.signal ?? AbortSignal.abort()

  useEffect(() => {
    const signal = page.current?.signal
    if (!overview || !signal) return
    // The Host answers from memory when it read the source a moment ago.
    for (const source of overview.sources) {
      for (const read of automatic(source)) void run(source, read, false, signal)
    }
  }, [overview, run])

  const refresh = useCallback(
    (source: DiscoverySource) => {
      for (const read of automatic(source)) void run(source, read, true, signalNow())
    },
    [run]
  )
  const refreshAll = useCallback(() => overview?.sources.forEach(refresh), [overview, refresh])
  const start = useCallback(
    (source: DiscoverySource, read: DiscoveryRead) => void run(source, read, true, signalNow()),
    [run]
  )
  return useMemo(
    () => ({ states, refresh, refreshAll, start }),
    [states, refresh, refreshAll, start]
  )
}
