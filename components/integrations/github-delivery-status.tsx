"use client"

import { useTranslations } from "next-intl"

import type { IntegrationAccountRow } from "@/lib/db/integration-types"

const localTime = (iso: string) => new Date(iso).toLocaleString()

/** What became of the events GitHub could not deliver to this device. */
export function GithubDeliveryStatus({ account }: { account: IntegrationAccountRow }) {
  const t = useTranslations("integrations.accounts.deliveries")
  if (account.providerId === "github-pat" && account.ingressEndpoint) {
    return <p className="text-xs text-muted-foreground">{t("tokenAccount")}</p>
  }
  const webhookPending = account.webhookChange && !account.webhookChange.switched && (
    <p role="status">{t("webhookPending")}</p>
  )
  const progress = account.deliveryCatchUp
  if (!progress) {
    return webhookPending ? (
      <div className="text-xs text-muted-foreground">{webhookPending}</div>
    ) : null
  }
  const { checkedAt, error, pausedUntil } = progress
  const missed = progress.missed.filter(
    (entry) => !entry.installationId || entry.installationId === account.remoteAccountId
  )
  const gaveUp = missed.filter((entry) => entry.state === "gaveUp")
  const owed = missed.length - gaveUp.length
  return (
    <div className="grid gap-1 text-xs text-muted-foreground">
      {webhookPending}
      {checkedAt && <p>{t("checked", { time: localTime(checkedAt) })}</p>}
      {pausedUntil && <p>{t("paused", { time: localTime(pausedUntil) })}</p>}
      {error && (
        <p role="status" className="text-destructive">
          {error.status ? t("failedStatus", { status: error.status }) : t("failed")}
        </p>
      )}
      {progress.unread.length > 0 && <p>{t("unread")}</p>}
      {owed > 0 && <p>{t("owed", { count: owed })}</p>}
      {gaveUp.length > 0 && (
        <details>
          <summary className="cursor-pointer text-destructive">
            {t("gaveUp", { count: gaveUp.length })}
          </summary>
          <p>{t("gaveUpHint")}</p>
          <ul className="max-h-48 list-disc overflow-auto pl-4">
            {gaveUp.map((entry) => (
              <li key={entry.guid} className="break-all">
                {entry.event ?? t("unknownEvent")} · {localTime(entry.firstTriedAt)} ·{" "}
                {entry.gaveUpBecause && t(`reasons.${entry.gaveUpBecause}`)} · {entry.guid}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
