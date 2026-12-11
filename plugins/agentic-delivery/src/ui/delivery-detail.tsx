"use client"

/**
 * One delivery: where it is, what it waits on, the decision a person owes it,
 * the merge a person may make, its plan and its timeline.
 *
 * Merging is the person's click: the Host merges only the head a person
 * accepted on this delivery's root (`ctx.changesets.merge`), and the
 * delivery's next pass completes the issue from the merge receipt.
 */
import { useState } from "react"
import type { PluginContext } from "@cognia/plugin-sdk"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button, Separator } from "@cognia/plugin-ui"

import { PLUGIN_ID } from "../env"
import { needsDeliveryCleanup, type Delivery } from "../records"
import { DecisionCard, runHref } from "./decision-card"
import {
  endReasonText,
  eventText,
  mergeableChangesetOf,
  stageText,
  statusText,
  statusVariant,
  timeline,
  waitText,
} from "./model"
import { useDeliveryEvents } from "./use-deliveries"

type MergeResult = Awaited<ReturnType<PluginContext["changesets"]["merge"]>>

export function issueHref(issueId: string): string {
  return `/issues?id=${encodeURIComponent(issueId)}`
}

export function DeliveryDetail({
  context,
  delivery,
  onBack,
}: {
  context: PluginContext
  delivery: Delivery
  onBack?: () => void
}) {
  const t = usePluginTranslations(PLUGIN_ID)
  const events = useDeliveryEvents(context, delivery.id)
  const changesetId = mergeableChangesetOf(delivery)
  const [merging, setMerging] = useState(false)
  const [merge, setMerge] = useState<MergeResult | { outcome: "failed"; detail?: string } | null>(
    null
  )
  const wait = waitText(t, delivery.wait)

  const mergeNow = async () => {
    if (!changesetId) return
    setMerging(true)
    try {
      setMerge(
        await context.changesets.merge({
          changesetId,
          rootId: delivery.rootId,
          ...(delivery.acceptance ? { decisionId: delivery.acceptance.decisionId } : {}),
        })
      )
    } catch (error) {
      setMerge({
        outcome: "failed",
        detail: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setMerging(false)
    }
  }

  return (
    <div className="flex flex-col gap-3 p-3 text-sm" data-testid="delivery-detail">
      <div className="flex items-start gap-2">
        {onBack ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={onBack}
          >
            {t("ui.back")}
          </Button>
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="font-mono text-xs text-muted-foreground">{delivery.issueIdentifier}</p>
          <h2 className="break-words font-medium leading-snug">{delivery.issueTitle}</h2>
        </div>
        <Badge variant={statusVariant(delivery)} className="shrink-0 text-[10px]">
          {statusText(t, delivery.status)}
        </Badge>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t("ui.field.stage")}</dt>
        <dd>{stageText(t, delivery)}</dd>
        <dt className="text-muted-foreground">{t("ui.field.profile")}</dt>
        <dd>{t(`ui.profile.${delivery.profile}`)}</dd>
        {delivery.engine ? (
          <>
            <dt className="text-muted-foreground">{t("ui.field.engine")}</dt>
            <dd>{t(`ui.engine.${delivery.engine}`)}</dd>
          </>
        ) : null}
        {delivery.targetRoot ? (
          <>
            <dt className="text-muted-foreground">{t("ui.field.repository")}</dt>
            <dd className="break-all font-mono">
              {delivery.targetRoot.label ?? delivery.targetRoot.path}
            </dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t("ui.field.branch")}</dt>
        <dd className="break-all font-mono">{delivery.branch}</dd>
        {wait ? (
          <>
            <dt className="text-muted-foreground">{t("ui.field.waiting")}</dt>
            <dd>{wait}</dd>
          </>
        ) : null}
        {delivery.outcome ? (
          <>
            <dt className="text-muted-foreground">{t("ui.field.outcome")}</dt>
            <dd>{endReasonText(t, delivery.outcome.reason)}</dd>
          </>
        ) : null}
        {needsDeliveryCleanup(delivery) ? (
          <>
            <dt className="text-muted-foreground">{t("ui.field.cleanup")}</dt>
            <dd className="text-destructive" data-testid="delivery-pending-cleanup">
              {t("ui.cleanup.pending", { steps: delivery.pendingCleanup!.join(", ") })}
            </dd>
          </>
        ) : null}
      </dl>

      <DecisionCard context={context} delivery={delivery} />

      {changesetId ? (
        <section
          className="flex flex-col gap-2 rounded-md border p-2.5 text-xs"
          aria-label={t("ui.merge.label")}
        >
          <p>{t("ui.merge.description")}</p>
          <div>
            <Button
              type="button"
              size="sm"
              className="h-7 text-xs"
              disabled={merging}
              onClick={() => void mergeNow()}
            >
              {merge?.outcome === "merged_receipt_pending"
                ? t("ui.merge.retryReceipt")
                : t("ui.merge.action")}
            </Button>
          </div>
          {merge ? (
            <p role="status" className="text-muted-foreground">
              {merge.outcome === "refused"
                ? t(`ui.merge.refused.${merge.reason}`)
                : merge.outcome === "merged_receipt_pending"
                  ? t("ui.merge.merged_receipt_pending", {
                      number: merge.number,
                      sha: merge.mergeSha.slice(0, 7),
                      error: merge.error,
                    })
                  : merge.outcome === "failed" && merge.detail
                    ? t("ui.merge.failedWithDetail", { error: merge.detail })
                    : t(`ui.merge.${merge.outcome}`)}
            </p>
          ) : null}
        </section>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {delivery.pullRequest ? (
          <Button asChild size="sm" variant="outline" className="h-7 text-xs">
            <a href={delivery.pullRequest.url} target="_blank" rel="noreferrer noopener">
              {t("ui.openPullRequest", { number: delivery.pullRequest.number })}
            </a>
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          onClick={() => context.ui.navigate(issueHref(delivery.issueId))}
        >
          {t("ui.openIssue")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          onClick={() => context.ui.navigate(runHref(delivery.rootId))}
        >
          {t("ui.openRun")}
        </Button>
      </div>

      {delivery.plan ? (
        <section className="flex flex-col gap-1 text-xs" aria-label={t("ui.plan.label")}>
          <h3 className="font-medium">
            {t("ui.plan.title", { revision: delivery.plan.revision })}
          </h3>
          <p className="whitespace-pre-wrap text-muted-foreground">{delivery.plan.summary}</p>
          <ol className="list-decimal pl-5">
            {delivery.plan.steps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </section>
      ) : null}

      <Separator />
      <section className="flex flex-col gap-1 text-xs" aria-label={t("ui.timeline")}>
        <h3 className="font-medium">{t("ui.timeline")}</h3>
        {events === undefined ? (
          <p className="text-muted-foreground">{t("ui.loading")}</p>
        ) : (
          <ol className="flex flex-col gap-1" data-testid="delivery-timeline">
            {timeline(events).map((event) => (
              <li key={event.id} className="flex gap-2">
                <time className="shrink-0 tabular-nums text-muted-foreground">
                  {new Date(event.at).toLocaleString()}
                </time>
                <span className="shrink-0 text-muted-foreground">{t(`stage.${event.stage}`)}</span>
                <span className="min-w-0 break-words">{eventText(t, event)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  )
}
