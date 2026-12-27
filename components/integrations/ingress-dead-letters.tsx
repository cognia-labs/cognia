"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  listIntegrationIngressDeadletterPage,
  retryIntegrationIngressDeadletter,
  type IngressDeadLetter,
  type IngressDeadLetterPage,
  type IngressRequeueOutcome,
} from "@/lib/integrations/ingress-client"

const PAGE = 20

/** What arrived for one account and could not be handled. */
export function IngressDeadLetters({ account }: { account?: IntegrationAccountRow }) {
  const t = useTranslations("integrations.subscriptions")
  return (
    <section aria-label={t("failedDeliveries")} className="space-y-2">
      <p className="text-sm font-medium">{t("failedDeliveries")}</p>
      <p className="text-xs text-muted-foreground">{t("deadLetterRetention")}</p>
      {account ? (
        // The key ends a list with its account and address: an answer that
        // arrives after a switch belongs to a list that is gone.
        <AccountDeadLetters
          key={`${account.id}:${account.ingressEndpoint?.routeId}`}
          pluginId={account.pluginId}
          accountId={account.id}
        />
      ) : (
        <p className="text-xs text-muted-foreground">{t("deadLetters.selectAccount")}</p>
      )}
    </section>
  )
}

function AccountDeadLetters({ pluginId, accountId }: { pluginId: string; accountId: string }) {
  const t = useTranslations("integrations.subscriptions")
  const tPage = useTranslations("integrations")
  const [page, setPage] = useState<IngressDeadLetterPage>()
  const [unavailable, setUnavailable] = useState(false)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<IngressRequeueOutcome | "error">()

  useEffect(() => {
    let current = true
    listIntegrationIngressDeadletterPage(pluginId, accountId, { pageSize: PAGE }).then(
      (first) => {
        if (!current) return
        setPage(first)
        setUnavailable(false)
      },
      () => current && setUnavailable(true)
    )
    return () => {
      current = false
    }
  }, [pluginId, accountId, revision])

  async function showMore(pageToken: string) {
    setBusy(true)
    try {
      const next = await listIntegrationIngressDeadletterPage(pluginId, accountId, {
        pageSize: PAGE,
        pageToken,
      })
      setPage((shown) => ({ ...next, items: [...(shown?.items ?? []), ...next.items] }))
    } catch {
      setUnavailable(true)
    } finally {
      setBusy(false)
    }
  }

  async function retry({ routeId, deliveryId }: IngressDeadLetter) {
    setBusy(true)
    setOutcome(undefined)
    try {
      setOutcome(await retryIntegrationIngressDeadletter(pluginId, accountId, routeId, deliveryId))
    } catch {
      setOutcome("error")
    } finally {
      setBusy(false)
      setRevision((value) => value + 1)
    }
  }

  const date = (at: number) => new Date(at).toLocaleString()
  return (
    <>
      {outcome && (
        <p role="status" className="text-xs">
          {t(`deadLetters.outcome.${outcome}`)}
        </p>
      )}
      {unavailable && (
        <p role="alert" className="text-xs text-destructive">
          {t("deadLetters.unavailable")}
        </p>
      )}
      {page && page.waiting > 0 && (
        <p className="text-xs text-muted-foreground">
          {t("deadLetters.waiting", { count: page.waiting })}
        </p>
      )}
      {page?.items.length === 0 && !unavailable && (
        <p className="text-xs text-muted-foreground">{t("noFailedDeliveries")}</p>
      )}
      <ul className="space-y-2">
        {page?.items.map((delivery) => (
          <li
            key={delivery.deliveryId}
            className="flex items-start justify-between gap-3 rounded border p-3 text-xs"
          >
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium break-all">
                {delivery.eventType
                  ? `${delivery.eventType} · ${delivery.deliveryId}`
                  : delivery.deliveryId}
              </p>
              <p className="text-muted-foreground">
                {delivery.reason === "bodyMissing"
                  ? t("deadLetters.bodyMissing", { date: date(delivery.failedAt) })
                  : t("deadLetters.failedAt", {
                      date: date(delivery.failedAt),
                      count: delivery.attempts,
                    })}
              </p>
              <p className="text-muted-foreground">
                {t("deadLetters.expires", { date: date(delivery.expiresAt) })}
              </p>
            </div>
            {delivery.reason !== "bodyMissing" && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={t("deadLetters.retryTarget", { delivery: delivery.deliveryId })}
                onClick={() => void retry(delivery)}
              >
                {t("requeue")}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {page?.nextPageToken && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void showMore(page.nextPageToken!)}
        >
          {tPage("showMore")}
        </Button>
      )}
    </>
  )
}
