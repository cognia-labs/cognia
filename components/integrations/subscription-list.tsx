"use client"

import { useState } from "react"
import { GitBranchIcon, Trash2Icon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import type { IntegrationAccountRow, IntegrationSubscriptionRow } from "@/lib/db/integration-types"
import { updateIntegrationSubscription } from "@/lib/db/integrations"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { removeSubscription } from "@/lib/integrations/subscription-setup"
import { subscriptionBlock } from "@/lib/integrations/subscription-state"
import { cn } from "@/lib/utils"

import {
  integrationEntryOf,
  useIntegrationLabels,
  type IntegrationEntry,
} from "./integration-labels"

export interface IntegrationSubscriptionListProps {
  subscriptions: IntegrationSubscriptionRow[]
  accounts: IntegrationAccountRow[]
  entries: readonly IntegrationEntry[]
}

/** What each subscription listens to and where it leads. */
export function IntegrationSubscriptionList({
  subscriptions,
  accounts,
  entries,
}: IntegrationSubscriptionListProps) {
  const t = useTranslations("integrations")
  const labels = useIntegrationLabels()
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

  return (
    <>
      <ul className="divide-y divide-foreground/6">
        {subscriptions.map((subscription) => {
          const account = accounts.find((entry) => entry.id === subscription.accountId)
          const entry = integrationEntryOf(entries, subscription)
          const resource = subscription.resourceId || t("subscriptions.allResources")
          const block = subscriptionBlock(subscription, account)
          const name = account?.label ?? t("approvals.accountGone")
          return (
            <li key={subscription.id} className="flex items-center gap-3 py-3">
              <GitBranchIcon
                aria-hidden
                className="size-[1.125rem] shrink-0 text-muted-foreground"
              />
              <div className="min-w-0 flex-1">
                <p
                  className={cn(
                    "text-sm font-medium break-all",
                    !subscription.enabled && "text-muted-foreground"
                  )}
                >
                  {resource}
                </p>
                <p className="text-[13px] text-pretty text-muted-foreground">
                  {subscription.eventTypes
                    .map((type) => labels.event(entry, type))
                    .join(t("access.separator"))}
                </p>
                <p className="text-[13px] text-pretty text-muted-foreground">
                  {subscription.inboxProjectionId
                    ? t("subscriptions.toInbox", {
                        view: labels.inboxView(entry, subscription.inboxProjectionId),
                        account: name,
                      })
                    : t("subscriptions.toListeners", { account: name })}
                </p>
                {block && (
                  <p
                    className={cn(
                      "text-[13px]",
                      block === "paused" ? "text-muted-foreground" : "text-destructive"
                    )}
                  >
                    {t(`subscriptions.blocked.${block}`)}
                  </p>
                )}
              </div>
              <Switch
                aria-label={t("subscriptions.switch", { resource })}
                checked={subscription.enabled}
                onCheckedChange={(enabled) =>
                  void updateIntegrationSubscription(subscription.pluginId, subscription.id, {
                    enabled,
                  })
                }
              />
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("subscriptions.removeTarget", { resource })}
                onClick={() => void remove(subscription)}
              >
                <Trash2Icon aria-hidden />
              </Button>
            </li>
          )
        })}
      </ul>
      {notice && (
        <p role="alert" className="text-sm text-destructive">
          {notice}
        </p>
      )}
    </>
  )
}
