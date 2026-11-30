"use client"

/**
 * The Deliveries rail view: every delivery, the ones waiting on a person
 * first, and one delivery's detail. The issue panel's "Show in Deliveries"
 * selects a delivery here (`selectDelivery`) before it opens the container.
 */
import { useSyncExternalStore } from "react"
import type { PluginViewProps } from "@cognia/plugin-sdk"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button, ScrollArea } from "@cognia/plugin-ui"

import { PLUGIN_ID } from "../env"
import { isTerminalDelivery, type Delivery } from "../records"
import { DeliveryDetail } from "./delivery-detail"
import {
  endReasonText,
  mergeableChangesetOf,
  pendingDecisionOf,
  stageText,
  statusText,
  statusVariant,
  waitText,
} from "./model"
import { useActiveContext, useDeliveries } from "./use-deliveries"

let selected: string | null = null
const listeners = new Set<() => void>()

/** Show one delivery's detail in the view (or the list, with `null`). */
export function selectDelivery(id: string | null): void {
  selected = id
  for (const listener of listeners) listener()
}

function subscribeSelection(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getSelection = () => selected

/** Waiting on a person, then running, then ended; newest first within each. */
export function orderDeliveries(deliveries: readonly Delivery[]): Delivery[] {
  const rank = (delivery: Delivery) =>
    pendingDecisionOf(delivery) || mergeableChangesetOf(delivery)
      ? 0
      : isTerminalDelivery(delivery)
        ? 2
        : 1
  return [...deliveries].sort(
    (left, right) => rank(left) - rank(right) || right.updatedAt - left.updatedAt
  )
}

export function DeliveryView(_props: PluginViewProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const context = useActiveContext()
  const deliveries = useDeliveries(context)
  const selectedId = useSyncExternalStore(subscribeSelection, getSelection, getSelection)

  if (!context) {
    return <p className="p-3 text-xs text-muted-foreground">{t("ui.inactive")}</p>
  }
  const current = selectedId
    ? deliveries?.find((delivery) => delivery.id === selectedId)
    : undefined
  if (current) {
    return (
      <ScrollArea className="h-full">
        <DeliveryDetail context={context} delivery={current} onBack={() => selectDelivery(null)} />
      </ScrollArea>
    )
  }

  return (
    <ScrollArea className="h-full">
      <div className="flex flex-col gap-2 p-3" data-testid="delivery-view">
        <h2 className="text-sm font-medium">{t("ui.title")}</h2>
        {deliveries === undefined ? (
          <p className="text-xs text-muted-foreground">{t("ui.loading")}</p>
        ) : deliveries.length === 0 ? (
          <div className="flex flex-col items-start gap-2 rounded-md border border-dashed p-3 text-xs">
            <p className="text-muted-foreground">{t("ui.empty")}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => context.ui.navigate("/bots")}
            >
              {t("ui.openBots")}
            </Button>
          </div>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {orderDeliveries(deliveries).map((delivery) => {
              const wait = waitText(t, delivery.wait)
              return (
                <li key={delivery.id}>
                  <button
                    type="button"
                    className="flex w-full flex-col gap-1 rounded-md border p-2 text-left text-xs hover:bg-accent/50"
                    onClick={() => selectDelivery(delivery.id)}
                    data-testid={`delivery-row-${delivery.id}`}
                  >
                    <span className="flex items-center gap-2">
                      <span className="font-mono text-muted-foreground">
                        {delivery.issueIdentifier}
                      </span>
                      <span className="flex-1" />
                      <Badge variant={statusVariant(delivery)} className="text-[10px]">
                        {statusText(t, delivery.status)}
                      </Badge>
                    </span>
                    <span className="line-clamp-2 font-medium">{delivery.issueTitle}</span>
                    <span className="text-muted-foreground">
                      {isTerminalDelivery(delivery)
                        ? delivery.outcome
                          ? endReasonText(t, delivery.outcome.reason)
                          : ""
                        : wait
                          ? `${stageText(t, delivery)} · ${wait}`
                          : stageText(t, delivery)}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </ScrollArea>
  )
}
