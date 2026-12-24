"use client"

/**
 * The one list of what waits on the person, for the Needs me page and the
 * badges that count it. Every caller shares one feed
 * (`hooks/inbox/responsibility-feed.ts`) for the current account and Host.
 */

import { useCallback, useMemo, useSyncExternalStore } from "react"

import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import {
  getResponsibilities,
  refreshResponsibilities,
  subscribeResponsibilities,
  UNREAD_RESPONSIBILITIES,
  type ResponsibilityList,
  type ResponsibilityScope,
} from "./responsibility-feed"
import type { InboxWriteRoute } from "@/lib/connectors/inbox-writes/route"
import { useInboxWriteRoute } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { getRuntimeSnapshot, subscribeRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

const pairedHostId = () => getRuntimeSnapshot().target?.id ?? ""
const noPairedHost = () => ""

function useResponsibilityScope(): ResponsibilityScope {
  const epoch = useActiveDatabaseEpoch()
  const route = useInboxWriteRoute()
  const drivenHostId = useRemoteHostStore((s) => s.activeHostId)
  const paired = useSyncExternalStore(subscribeRuntimeSnapshot, pairedHostId, noPairedHost)
  return useMemo(
    () => ({ epoch, route, host: `${drivenHostId ?? ""}|${paired}` }),
    [epoch, route, drivenHostId, paired]
  )
}

function useFeed<T>(scope: ResponsibilityScope, select: (list: ResponsibilityList) => T): T {
  const subscribe = useCallback(
    (onChange: () => void) => subscribeResponsibilities(scope, onChange),
    [scope]
  )
  return useSyncExternalStore(
    subscribe,
    () => select(getResponsibilities(scope)),
    () => select(UNREAD_RESPONSIBILITIES)
  )
}

const wholeList = (list: ResponsibilityList) => list
const howMany = (list: ResponsibilityList) => list.items.length

export function usePersonalResponsibilities(): ResponsibilityList & {
  route: InboxWriteRoute
  /** Ask every queue again. */
  refresh: () => Promise<void>
} {
  const scope = useResponsibilityScope()
  const list = useFeed(scope, wholeList)
  const refresh = useCallback(() => refreshResponsibilities(scope), [scope])
  return useMemo(() => ({ ...list, route: scope.route, refresh }), [list, scope, refresh])
}

export function usePersonalResponsibilityCount(): number {
  return useFeed(useResponsibilityScope(), howMany)
}
