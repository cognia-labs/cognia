"use client"

import { useEffect, useId, useState } from "react"
import { HistoryIcon, RssIcon, ShieldCheckIcon, WebhookIcon, type LucideIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { getIntegrationIngressPublicUrl } from "@/lib/integrations/ingress-client"
import { toPublicWebhookUrl } from "@/lib/integrations/webhook-url"
import { isGithubIntegration } from "@/lib/policy/action-review/github-targets"
import { cn } from "@/lib/utils"

import { IntegrationAccountOutboundRecipients } from "./account-outbound-recipients"
import { Section } from "./account-permissions"
import { IntegrationAccountWebhookDialog } from "./account-webhook-dialog"
import { GithubDeliveryStatus } from "./github-delivery-status"
import { integrationEntryOf, type IntegrationEntry } from "./integration-labels"

export interface AccountEventsProps {
  group: IntegrationAccountGroup
  entries: readonly IntegrationEntry[]
  subscriptions: number
  /** Integrations run on this device, so its listener can be changed here. */
  runsHere: boolean
  onSubscribe: () => void
}

/** How the service's events reach this device, and what goes back unattended. */
export function AccountEvents({
  group,
  entries,
  subscriptions,
  runsHere,
  onSubscribe,
}: AccountEventsProps) {
  const t = useTranslations("integrations.events")
  const heading = useId()
  const { rows, account } = group
  const definition = integrationEntryOf(entries, account)?.definition
  const listening = rows.filter((row) => row.ingressEndpoint)
  if (!definition?.ingress && !listening.length && !definition?.eventTypes.length) return null
  const github = definition ? isGithubIntegration(definition) : false

  return (
    <Section id={heading} title={t("title")}>
      <ul className="divide-y divide-foreground/6">
        <Line icon={RssIcon} title={t("subscriptions", { count: subscriptions })}>
          {runsHere && (
            <Button size="sm" variant="outline" onClick={onSubscribe}>
              {t("subscribe")}
            </Button>
          )}
        </Line>
        {listening.map((row) => (
          <WebhookLine key={row.id} account={row} runsHere={runsHere} />
        ))}
        {!listening.length && definition?.ingress && (
          <Line icon={WebhookIcon} title={t("webhook")} detail={t("notConfigured")} />
        )}
        {github && listening.length > 0 && (
          <Line
            icon={HistoryIcon}
            title={t("missed")}
            detail={
              account.providerId === "github-pat" ? (
                t("missedToken")
              ) : (
                <GithubDeliveryStatus account={account} />
              )
            }
          />
        )}
        {github && (
          <Line
            icon={ShieldCheckIcon}
            title={t("unattended")}
            detail={<IntegrationAccountOutboundRecipients accounts={rows} />}
          />
        )}
      </ul>
    </Section>
  )
}

function WebhookLine({ account, runsHere }: { account: IntegrationAccountRow; runsHere: boolean }) {
  const t = useTranslations("integrations")
  const [listener, setListener] = useState<string>()
  const [changing, setChanging] = useState(false)
  const [notice, setNotice] = useState<string>()
  const endpoint = account.ingressEndpoint!

  useEffect(() => {
    let current = true
    getIntegrationIngressPublicUrl(endpoint.routeId).then(
      (url) => current && setListener(url),
      // Without it the line still says whether a public address is set.
      () => undefined
    )
    return () => {
      current = false
    }
  }, [endpoint.routeId])

  const publicUrl = listener && toPublicWebhookUrl(listener, endpoint.publicBaseUrl)
  return (
    <Line
      icon={WebhookIcon}
      title={t("events.webhook")}
      detail={
        <>
          {publicUrl && <code className="block break-all">{publicUrl}</code>}
          {listener && !publicUrl && (
            <>
              <span className="block">{t("accounts.webhookLocalOnly")}</span>
              <span className="block break-all">
                {t("accounts.localListener")}: <code>{listener}</code>
              </span>
            </>
          )}
          {notice && (
            <span role="status" className="block text-foreground">
              {notice}
            </span>
          )}
        </>
      }
    >
      {runsHere && (
        <Button
          size="sm"
          variant="outline"
          aria-label={t("accounts.webhook.changeTarget", { account: account.label })}
          onClick={() => {
            setNotice(undefined)
            setChanging(true)
          }}
        >
          {t("accounts.webhook.change")}
        </Button>
      )}
      {changing && (
        <IntegrationAccountWebhookDialog
          account={account}
          onClose={() => setChanging(false)}
          onChanged={setNotice}
        />
      )}
    </Line>
  )
}

function Line({
  icon: Icon,
  title,
  detail,
  children,
}: {
  icon: LucideIcon
  title: string
  detail?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <li
      className={cn("flex flex-wrap items-start gap-x-3 gap-y-2 py-3", !detail && "items-center")}
    >
      <Icon aria-hidden className="mt-px size-[1.125rem] shrink-0 text-muted-foreground" />
      <div className={cn("min-w-0 flex-1", detail && "basis-52")}>
        <p className="text-sm font-medium">{title}</p>
        {detail && (
          <div className="mt-0.5 text-[13px] leading-relaxed text-pretty text-muted-foreground">
            {detail}
          </div>
        )}
      </div>
      {children}
    </li>
  )
}
