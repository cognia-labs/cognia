"use client"

import { useState } from "react"
import { PlusIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { ResponsiveDetailSheet } from "@/components/shared/responsive-detail-sheet"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { useReturnFocus } from "@/hooks/ui/use-return-focus"
import type { IntegrationAccountRow, IntegrationSubscriptionRow } from "@/lib/db/integration-types"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"

import { EventRecipientsPreview } from "./event-recipients-preview"
import { FailedEventDeliveries } from "./failed-event-deliveries"
import { IngressDeadLetters } from "./ingress-dead-letters"
import {
  integrationEntryOf,
  useIntegrationLabels,
  type IntegrationEntry,
} from "./integration-labels"
import { IntegrationSubscriptionForm } from "./subscription-form"
import { IntegrationSubscriptionList } from "./subscription-list"

export interface SubscriptionsPanelProps {
  groups: readonly IntegrationAccountGroup[]
  accounts: IntegrationAccountRow[]
  subscriptions: IntegrationSubscriptionRow[]
  entries: readonly IntegrationEntry[]
  runsHere: boolean
  /** The account to subscribe to, when the person came to add one. */
  adding: string | undefined
  /** Opens the form for an account, or closes it. */
  onAddingChange: (groupId: string | undefined) => void
}

/** Several rows can be one person; the one that receives events takes the new ones too. */
const subscribingRow = ({ rows, account }: IntegrationAccountGroup) =>
  rows.find((row) => row.ingressEndpoint) ?? account

/** Everything about events: what is subscribed, who receives it, and what got stuck. */
export function SubscriptionsPanel({
  groups,
  accounts,
  subscriptions,
  entries,
  runsHere,
  adding,
  onAddingChange,
}: SubscriptionsPanelProps) {
  const t = useTranslations("integrations.subscriptions")
  const labels = useIntegrationLabels()
  const [filter, setFilter] = useState("")
  const chosen =
    groups.find(({ id }) => id === filter) ?? (groups.length === 1 ? groups[0] : undefined)
  const shown = chosen
    ? subscriptions.filter(({ accountId }) => chosen.rows.some(({ id }) => id === accountId))
    : subscriptions
  const target = groups.find(({ id }) => id === adding)
  const targetRow = target && subscribingRow(target)

  return (
    <div className="grid gap-8">
      <div>
        <div className="mb-1 flex flex-wrap items-center gap-2.5">
          {groups.length > 1 && (
            <NativeSelect
              aria-label={t("filter")}
              wrapperClassName="min-w-0 max-w-full"
              value={filter}
              onChange={({ target: { value } }) => setFilter(value)}
            >
              <option value="">{t("allAccounts")}</option>
              {groups.map(({ id, account }) => (
                <option key={id} value={id}>
                  {account.label}
                </option>
              ))}
            </NativeSelect>
          )}
          {runsHere && groups.length > 0 && (
            <Button
              variant="outline"
              className="ml-auto"
              onClick={() => onAddingChange((chosen ?? groups[0]).id)}
            >
              <PlusIcon aria-hidden />
              {t("add")}
            </Button>
          )}
        </div>
        {shown.length ? (
          <IntegrationSubscriptionList
            subscriptions={shown}
            accounts={accounts}
            entries={entries}
          />
        ) : (
          <p className="py-4 text-sm text-pretty text-muted-foreground">
            {t(groups.length ? "empty" : "needsAccount")}
          </p>
        )}
      </div>
      <FailedEventDeliveries
        accounts={accounts}
        canRetry={runsHere}
        eventLabel={(event) => labels.event(integrationEntryOf(entries, event), event.eventType)}
        inboxViewLabel={(event, view) => labels.inboxView(integrationEntryOf(entries, event), view)}
      />
      {groups.length > 0 && <IngressDeadLetters account={chosen && subscribingRow(chosen)} />}
      <EventRecipientsPreview
        accounts={accounts}
        eventLabel={(event) => labels.event(integrationEntryOf(entries, event), event.eventType)}
        inboxViewLabel={(event, view) => labels.inboxView(integrationEntryOf(entries, event), view)}
      />
      {target && targetRow && (
        <AddSheet title={t("add")} onClose={() => onAddingChange(undefined)}>
          <IntegrationSubscriptionForm
            accounts={groups.map(subscribingRow)}
            account={targetRow}
            onAccountChange={(id) =>
              onAddingChange(groups.find(({ rows }) => rows.some((row) => row.id === id))?.id)
            }
            entry={integrationEntryOf(entries, targetRow)}
            runsHere={runsHere}
            eventLabel={labels.event}
            inboxViewLabel={labels.inboxView}
          />
        </AddSheet>
      )}
    </div>
  )
}

function AddSheet({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
}) {
  useReturnFocus()
  return (
    <ResponsiveDetailSheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      contentClassName="sm:max-w-[27.5rem]"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
        {children}
      </div>
    </ResponsiveDetailSheet>
  )
}
