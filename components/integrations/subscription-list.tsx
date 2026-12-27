"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { updateIntegrationSubscription } from "@/lib/db/integrations"
import type { IntegrationAccountRow, IntegrationSubscriptionRow } from "@/lib/db/integration-types"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { removeSubscription } from "@/lib/integrations/subscription-setup"
import { subscriptionBlock } from "@/lib/integrations/subscription-state"

interface IntegrationSubscriptionListProps {
  subscriptions: IntegrationSubscriptionRow[]
  accounts: IntegrationAccountRow[]
  /** The name of an event type, as the forms show it. */
  eventLabel: (subscription: IntegrationSubscriptionRow, eventType: string) => string
}

export function IntegrationSubscriptionList({
  subscriptions,
  accounts,
  eventLabel,
}: IntegrationSubscriptionListProps) {
  const t = useTranslations("integrations")
  const [notice, setNotice] = useState<string>()

  async function remove({ pluginId, id }: IntegrationSubscriptionRow) {
    setNotice(undefined)
    try {
      const { failedRepositories } = await removeSubscription(pluginId, id, {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      if (failedRepositories.length > 0) {
        setNotice(
          t("subscriptions.webhooksUnchanged", { repositories: failedRepositories.join(", ") })
        )
      }
    } catch {
      setNotice(t("errors.subscriptionRemoval"))
    }
  }

  const rows = subscriptions.map((subscription) => {
    const account = accounts.find((entry) => entry.id === subscription.accountId)
    const resource = subscription.resourceId || t("subscriptions.allResources")
    const block = subscriptionBlock(subscription, account)
    return (
      <div
        key={subscription.id}
        className="flex flex-wrap items-center justify-between gap-3 rounded border p-3"
      >
        <div className="min-w-0 flex-1 basis-64 text-xs">
          <p className="font-medium">
            {subscription.eventTypes
              .map((eventType) => eventLabel(subscription, eventType))
              .join(", ")}
          </p>
          <p className="break-all text-muted-foreground">{resource}</p>
          {block && (
            <p className={block === "paused" ? "text-muted-foreground" : "text-destructive"}>
              {t(`subscriptions.blocked.${block}`)}
            </p>
          )}
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="outline"
            aria-label={t(
              subscription.enabled ? "subscriptions.pauseTarget" : "subscriptions.resumeTarget",
              { resource }
            )}
            onClick={() =>
              updateIntegrationSubscription(subscription.pluginId, subscription.id, {
                enabled: !subscription.enabled,
              })
            }
          >
            {t(subscription.enabled ? "subscriptions.pause" : "subscriptions.resume")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => void remove(subscription)}>
            {t("remove")}
          </Button>
        </div>
      </div>
    )
  })
  return (
    <>
      {rows}
      {notice && (
        <p role="alert" className="text-sm text-destructive">
          {notice}
        </p>
      )}
    </>
  )
}
