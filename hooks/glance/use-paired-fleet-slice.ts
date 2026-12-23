"use client"

/**
 * The paired computer's task summary, for the phone's Fleet page.
 *
 * Glance counts every task the computer's island holds; the Fleet page's own
 * snapshot only has the agents the computer monitors. Reading the same summary
 * here is what lets the page account for the rest, so a tapped count and the
 * list behind it agree.
 *
 * The page sits outside `MobileGlanceProvider`, so it holds its own lease on
 * the shared store, for the one module it reads and only while it is on screen.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react"

import { useDocumentHidden } from "@/hooks/use-document-hidden"
import { DEFAULT_GLANCE_MOBILE_SETTINGS } from "@/lib/glance/mobile-layout"
import { glanceDemandOf } from "@/lib/glance/remote/demand"
import { glancePhoneStore } from "@/lib/glance/remote/phone-store"
import type { GlanceFleetSlice } from "@/lib/glance/snapshot"

import { useGlanceHost } from "./use-glance-host"

export interface PairedFleetSlice {
  slice: GlanceFleetSlice | null
  /** A summary is on its way and none has arrived yet. */
  pending: boolean
  /** The slice is the last reading of a computer that stopped answering. */
  stale: boolean
}

export function usePairedFleetSlice(): PairedFleetSlice {
  const { paired, supported } = useGlanceHost()
  const hidden = useDocumentHidden()
  const wanted = paired && supported === true && !hidden
  const demand = useMemo(
    () =>
      glanceDemandOf(
        DEFAULT_GLANCE_MOBILE_SETTINGS,
        [{ id: "fleet", size: "standard", hidden: false }],
        null
      ),
    []
  )
  useEffect(() => (wanted ? glancePhoneStore.hold(demand) : undefined), [wanted, demand])

  const remote = useSyncExternalStore(
    glancePhoneStore.subscribe,
    glancePhoneStore.getState,
    glancePhoneStore.getState
  )
  const slice = paired && supported === true ? (remote.snapshot?.fleet ?? null) : null
  return {
    slice,
    pending:
      paired &&
      slice === null &&
      (supported === null ||
        (supported && (remote.status === "idle" || remote.status === "connecting"))),
    stale: slice !== null && (remote.status === "offline" || remote.status === "unavailable"),
  }
}
