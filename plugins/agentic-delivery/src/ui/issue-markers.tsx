"use client"

/**
 * The delivery's stage marker on an issue: a badge on its board card and
 * list row (`issue.card.badges`), and a band in its detail panel
 * (`issue.detail.panel`) with the decision a person owes it.
 *
 * Only local issues have deliveries. Both read the issue's newest delivery
 * from the plugin's own table, so the marker moves as the delivery does.
 */
import type { ExtensionProps, IssueSlotContext } from "@cognia/plugin-sdk/extensions"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button } from "@cognia/plugin-ui"

import { PLUGIN_ID } from "../env"
import { isTerminalDelivery } from "../records"
import { DecisionCard } from "./decision-card"
import { selectDelivery } from "./delivery-view"
import {
  endReasonText,
  isMarkedOnCard,
  latestDelivery,
  pendingDecisionOf,
  stageText,
  statusText,
  statusVariant,
  waitText,
} from "./model"
import { useActiveContext, useIssueDeliveries } from "./use-deliveries"

/** The view container `plugin.json` declares. */
export const VIEW_CONTAINER_ID = "agentic-delivery"

function localIssueId(context: ExtensionProps["context"]): string | undefined {
  const slot = context as Partial<IssueSlotContext> | undefined
  return slot?.source === "local" && typeof slot.issueId === "string" ? slot.issueId : undefined
}

export function DeliveryIssueBadge({ context: slot }: ExtensionProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const context = useActiveContext()
  const delivery = latestDelivery(useIssueDeliveries(context, localIssueId(slot)))
  if (!delivery || !isMarkedOnCard(delivery)) return null
  const owed = pendingDecisionOf(delivery) !== null
  return (
    <Badge
      variant={statusVariant(delivery)}
      className="h-5 px-1.5 text-[10px] font-normal"
      title={waitText(t, delivery.wait) ?? statusText(t, delivery.status)}
      data-testid="delivery-issue-badge"
    >
      {delivery.status === "failed"
        ? t("ui.badge.failed")
        : owed
          ? t("ui.badge.decision", { stage: t(`stage.${delivery.stage}`) })
          : t("ui.badge.stage", { stage: t(`stage.${delivery.stage}`) })}
    </Badge>
  )
}

export function DeliveryIssuePanel({ context: slot }: ExtensionProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const context = useActiveContext()
  const delivery = latestDelivery(useIssueDeliveries(context, localIssueId(slot)))
  if (!context || !delivery) return null
  const wait = waitText(t, delivery.wait)
  const ended = isTerminalDelivery(delivery)

  const show = () => {
    selectDelivery(delivery.id)
    void context.ui.openViewContainer(VIEW_CONTAINER_ID).catch(() => undefined)
  }

  return (
    <section
      className="flex flex-col gap-2 rounded-md border p-2.5 text-xs"
      aria-label={t("ui.panel.label")}
      data-testid="delivery-issue-panel"
    >
      <div className="flex items-center gap-2">
        <span className="font-medium">{t("ui.panel.title")}</span>
        <Badge variant={statusVariant(delivery)} className="text-[10px]">
          {statusText(t, delivery.status)}
        </Badge>
        <span className="flex-1" />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-[11px]"
          onClick={show}
        >
          {t("ui.panel.show")}
        </Button>
      </div>
      <p className="text-muted-foreground">
        {ended
          ? delivery.outcome
            ? endReasonText(t, delivery.outcome.reason)
            : statusText(t, delivery.status)
          : wait
            ? `${stageText(t, delivery)} · ${wait}`
            : stageText(t, delivery)}
      </p>
      <DecisionCard context={context} delivery={delivery} compact />
    </section>
  )
}
