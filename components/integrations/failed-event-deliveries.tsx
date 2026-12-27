"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { InboxIcon } from "lucide-react"
import { SettingsBlock } from "@/components/settings/common/settings-block"
import { Button } from "@/components/ui/button"
import { listFailedIntegrationEvents } from "@/lib/db/integrations"
import {
  INTEGRATION_PROJECTION_STEPS,
  type IntegrationAccountRow,
  type IntegrationEventRow,
  type IntegrationProjectionState,
  type IntegrationProjectionStep,
} from "@/lib/db/integration-types"
import { retryIntegrationEvent } from "@/lib/integrations/events"
import { loadEventTargetNames } from "./event-target-names"

const PAGE = 20

/** One consumer, or one of its targets, that never took the event. */
interface UnfinishedTarget {
  step: IntegrationProjectionStep
  /** The workflow, Bot installation or inbox view; absent when the whole step is owed. */
  id?: string
  errorCode?: string
}

function unfinishedTargets(row: IntegrationEventRow): UnfinishedTarget[] {
  const steps = row.projectionSteps
  if (!steps) return []
  return INTEGRATION_PROJECTION_STEPS.flatMap((step): UnfinishedTarget[] => {
    const { status, errorCode } = steps[step]
    if (status === "complete") return []
    const isOwed = (target: { status: string }) =>
      target.status === "pending" || target.status === "failed"
    const targets =
      step === "workflow"
        ? (steps.workflow.targets ?? [])
            .filter(isOwed)
            .map((target) => ({ id: target.workflowId, errorCode: target.errorCode }))
        : step === "bots"
          ? (steps.bots.retryInstallationIds ?? []).map((id) => ({ id, errorCode }))
          : step === "inbox"
            ? (steps.inbox.targets ?? [])
                .filter(isOwed)
                .map((target) => ({ id: target.projectionId, errorCode: target.errorCode }))
            : []
    if (targets.length === 0) return [{ step, errorCode }]
    return targets.map((target) => ({
      step,
      id: target.id,
      errorCode: target.errorCode ?? errorCode,
    }))
  })
}

async function loadFailedEvents(limit: number) {
  const { rows, more } = await listFailedIntegrationEvents(limit)
  const owed = rows.map((event) => ({ event, targets: unfinishedTargets(event) }))
  const idsOf = (step: IntegrationProjectionStep) =>
    owed.flatMap(({ targets }) =>
      targets.flatMap((target) => (target.step === step && target.id ? [target.id] : []))
    )
  const names = await loadEventTargetNames({ workflows: idsOf("workflow"), bots: idsOf("bots") })
  return { owed, names, more }
}

export interface FailedEventDeliveriesProps {
  accounts: readonly IntegrationAccountRow[]
  /** Integrations run on this device, so a retry can run here. */
  canRetry: boolean
  eventLabel: (event: IntegrationEventRow) => string
  inboxViewLabel: (event: IntegrationEventRow, viewId: string) => string
}

/**
 * Events that were received but given up on: what each one did not reach, why,
 * and until when it can be tried again. Renders nothing while there are none.
 */
export function FailedEventDeliveries({
  accounts,
  canRetry,
  eventLabel,
  inboxViewLabel,
}: FailedEventDeliveriesProps) {
  const t = useTranslations("integrations")
  const [limit, setLimit] = useState(PAGE)
  const failed = useLiveQuery(() => loadFailedEvents(limit), [limit])
  const [retrying, setRetrying] = useState<string>()
  const [outcome, setOutcome] = useState<IntegrationProjectionState | "gone" | "error">()

  if (!failed || (failed.owed.length === 0 && !outcome)) return null

  async function retry(eventId: string) {
    setRetrying(eventId)
    setOutcome(undefined)
    try {
      setOutcome((await retryIntegrationEvent(eventId)) ?? "gone")
    } catch {
      setOutcome("error")
    } finally {
      setRetrying(undefined)
    }
  }

  function targetName(event: IntegrationEventRow, { step, id }: UnfinishedTarget): string {
    if (!id) return t(`failedEvents.consumers.${step}`)
    const name = step === "inbox" ? inboxViewLabel(event, id) : failed?.names.get(id)
    return t(`failedEvents.targets.${step as "workflow" | "bots" | "inbox"}`, { name: name ?? id })
  }

  function reason(code: string | undefined): string {
    if (code === "bot_not_ready") return t("failedEvents.reasons.botNotReady")
    if (code === "plugin_unavailable") return t("failedEvents.reasons.pluginUnavailable")
    if (!code || code === "projection_failed") return t("failedEvents.reasons.failed")
    return t("failedEvents.reasons.code", { code })
  }

  return (
    <SettingsBlock
      icon={<InboxIcon />}
      title={t("failedEvents.title")}
      description={t("failedEvents.description")}
      headingLevel={2}
      contentClassName="space-y-2"
    >
      {outcome && (
        <p role="status" className="text-sm">
          {t(`failedEvents.retryOutcome.${outcome}`)}
        </p>
      )}
      <ul className="space-y-2">
        {failed.owed.map(({ event, targets }) => {
          const account = accounts.find((candidate) => candidate.id === event.accountId)
          return (
            <li
              key={event.id}
              className="flex items-start justify-between gap-3 rounded border p-3 text-xs"
            >
              <div className="min-w-0 space-y-1">
                <p className="font-medium break-words">
                  {eventLabel(event)}
                  {event.resource ? ` · ${event.resource.name ?? event.resource.id}` : null}
                </p>
                <p className="text-muted-foreground">
                  {account?.label ?? event.integrationId} ·{" "}
                  {t("failedEvents.receivedAt", {
                    date: new Date(event.receivedAt).toLocaleString(),
                  })}
                </p>
                <ul className="space-y-0.5">
                  {targets.map((target, index) => (
                    <li key={index} className="break-words">
                      {targetName(event, target)}: {reason(target.errorCode)}
                    </li>
                  ))}
                </ul>
                {event.projectionDueAt !== undefined && (
                  <p className="text-muted-foreground">
                    {t("failedEvents.retryUntil", {
                      date: new Date(event.projectionDueAt).toLocaleString(),
                    })}
                  </p>
                )}
              </div>
              {canRetry && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={retrying !== undefined}
                  onClick={() => void retry(event.id)}
                >
                  {t("failedEvents.retry")}
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      {failed.more && (
        <Button size="sm" variant="ghost" onClick={() => setLimit((current) => current + PAGE)}>
          {t("showMore")}
        </Button>
      )}
    </SettingsBlock>
  )
}
