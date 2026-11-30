/**
 * Live reads for the delivery screens.
 *
 * The plugin's own tables re-render through `useLiveQuery` (the host's Dexie
 * instance). A decision lives in the Host's tables behind
 * `ctx.deliveryDecisions`, so it is read when the delivery changes and
 * re-read while the delivery waits on it: the dialog a person answers in
 * writes there, and the delivery itself only moves once a run picks the
 * answer up.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import type { PluginContext } from "@cognia/plugin-sdk"
import { useLiveQuery } from "@cognia/plugin-ui"

import { getActiveContext, subscribeActiveContext } from "../active"
import { deliveryStoreOf, type Delivery, type DeliveryEvent, type DeliveryStore } from "../records"
import { pendingDecisionOf } from "./model"

/** How often a shown decision is re-read while it waits. */
export const DECISION_REFRESH_MS = 15_000

type PluginDeliveryDecision = Awaited<ReturnType<PluginContext["deliveryDecisions"]["get"]>>

export function useActiveContext(): PluginContext | null {
  return useSyncExternalStore(subscribeActiveContext, getActiveContext, getActiveContext)
}

function useStore(context: PluginContext | null): DeliveryStore | null {
  return useMemo(() => (context?.dexie ? deliveryStoreOf(context.dexie) : null), [context])
}

export function useDeliveries(context: PluginContext | null): Delivery[] | undefined {
  const store = useStore(context)
  return useLiveQuery(() => (store ? store.list() : []), [store], undefined)
}

export function useIssueDeliveries(
  context: PluginContext | null,
  issueId: string | undefined
): Delivery[] | undefined {
  const store = useStore(context)
  return useLiveQuery(
    () => (store && issueId ? store.forIssue(issueId) : []),
    [store, issueId],
    undefined
  )
}

export function useDeliveryEvents(
  context: PluginContext | null,
  deliveryId: string | undefined
): DeliveryEvent[] | undefined {
  const store = useStore(context)
  return useLiveQuery(
    () => (store && deliveryId ? store.events(deliveryId) : []),
    [store, deliveryId],
    undefined
  )
}

/**
 * The decision a delivery waits on: `undefined` while it loads, `null` when
 * it waits on none (or the Host no longer has it).
 */
export function usePendingDecision(
  context: PluginContext | null,
  delivery: Delivery | undefined
): PluginDeliveryDecision | undefined {
  const pending = delivery ? pendingDecisionOf(delivery) : null
  const rootId = delivery?.rootId
  const requestKey = pending?.requestKey
  const revision = delivery?.updatedAt
  const [state, setState] = useState<{ key: string; decision: PluginDeliveryDecision } | null>(null)
  const key = rootId && requestKey ? `${rootId}:${requestKey}:${revision}` : null

  useEffect(() => {
    if (!context || !rootId || !requestKey || !key) return
    let cancelled = false
    const read = () => {
      context.deliveryDecisions
        .get(rootId, requestKey)
        .then((decision) => {
          if (!cancelled) setState({ key, decision })
        })
        .catch(() => {
          if (!cancelled) setState({ key, decision: null })
        })
    }
    read()
    const timer = setInterval(read, DECISION_REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [context, rootId, requestKey, key])

  if (!key) return null
  return state?.key === key ? state.decision : undefined
}
