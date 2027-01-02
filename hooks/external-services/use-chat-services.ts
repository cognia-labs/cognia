"use client"

import { useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { listServiceConnections } from "@/lib/db/external-services"
import {
  getExternalServiceCatalogRevision,
  listExternalServices,
  subscribeExternalServiceCatalog,
} from "@/lib/external-services/catalog"

/**
 * The external services that plugins offer to chat, and how many of them are
 * connected now. A service that is paused, waits for a sign-in, or has chat
 * switched off is offered but not connected. Two accounts of one service count
 * once. `active` is whether the count is on screen.
 */
export function useChatServices(active: boolean): { offered: number; connected: number } {
  useSyncExternalStore(
    subscribeExternalServiceCatalog,
    getExternalServiceCatalogRevision,
    getExternalServiceCatalogRevision
  )
  const offered = new Set(
    listExternalServices()
      .filter(({ definition }) =>
        definition.providers.some(({ surfaces }) => surfaces.includes("chat"))
      )
      .map(({ pluginId, definition }) => JSON.stringify([pluginId, definition.id]))
  )
  const connections = useLiveQuery(
    () => (active ? listServiceConnections({ status: "connected" }) : []),
    [active]
  )
  const connected = new Set(
    (connections ?? [])
      .filter(({ enabledSurfaces }) => enabledSurfaces.includes("chat"))
      .map(({ pluginId, serviceId }) => JSON.stringify([pluginId, serviceId]))
      .filter((key) => offered.has(key))
  )
  return { offered: offered.size, connected: connected.size }
}
