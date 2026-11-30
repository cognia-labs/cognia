"use client"

/**
 * The decision a delivery waits on, and the way to answer it.
 *
 * The plugin may not answer for a person: "Answer" opens the Host's own
 * dialog (`ctx.deliveryDecisions.open`), which records the person's approve,
 * revise or reject through the run control gate. Where nothing here can show
 * that dialog, the card points at the run, whose cockpit answers it too.
 */
import { useState } from "react"
import type { PluginContext } from "@cognia/plugin-sdk"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button } from "@cognia/plugin-ui"

import { PLUGIN_ID } from "../env"
import type { Delivery } from "../records"
import { pendingDecisionOf } from "./model"
import { usePendingDecision } from "./use-deliveries"

type OpenOutcome = Awaited<ReturnType<PluginContext["deliveryDecisions"]["open"]>>

export function runHref(rootId: string): string {
  return `/agent-runs?run=${encodeURIComponent(rootId)}`
}

export function DecisionCard({
  context,
  delivery,
  compact = false,
}: {
  context: PluginContext
  delivery: Delivery
  compact?: boolean
}) {
  const t = usePluginTranslations(PLUGIN_ID)
  const pending = pendingDecisionOf(delivery)
  const decision = usePendingDecision(context, delivery)
  const [opening, setOpening] = useState(false)
  const [outcome, setOutcome] = useState<OpenOutcome | { opened: false; reason: "failed" } | null>(
    null
  )
  if (!pending) return null

  const open = async () => {
    setOpening(true)
    try {
      setOutcome(await context.deliveryDecisions.open(delivery.rootId, pending.requestKey))
    } catch {
      setOutcome({ opened: false, reason: "failed" })
    } finally {
      setOpening(false)
    }
  }

  const answered = decision && decision.status !== "pending"
  return (
    <section
      className="flex flex-col gap-2 rounded-md border border-primary/40 bg-primary/5 p-2.5 text-xs"
      aria-label={t("ui.decisionCard.label")}
      data-testid="delivery-decision-card"
    >
      <div className="flex items-center gap-2">
        <span className="font-medium">{t(`ui.decision.${pending.kind}`)}</span>
        {decision?.overdue ? (
          <Badge variant="destructive" className="text-[10px]">
            {t("ui.decisionCard.overdue")}
          </Badge>
        ) : null}
      </div>
      {!compact && decision ? (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{decision.title}</p>
      ) : null}
      {answered ? (
        <p role="status" className="text-muted-foreground">
          {t("ui.decisionCard.answered")}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-7 text-xs"
            disabled={opening}
            onClick={() => void open()}
          >
            {t("ui.decisionCard.answer")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            onClick={() => context.ui.navigate(runHref(delivery.rootId))}
          >
            {t("ui.openRun")}
          </Button>
        </div>
      )}
      {outcome && !outcome.opened ? (
        <p role="status" className="text-muted-foreground">
          {t(`ui.decisionCard.notOpened.${outcome.reason}`)}
        </p>
      ) : null}
    </section>
  )
}
