"use client"

import { useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { RouteIcon } from "lucide-react"
import { SettingsBlock } from "@/components/settings/common/settings-block"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import type { BotEventSkipReason } from "@/lib/bot/events/dispatch"
import type { IntegrationAccountRow, IntegrationEventRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import {
  integrationEventEnvelope,
  resolveIntegrationEventTargets,
  type IntegrationEventTargets,
} from "@/lib/integrations/event-targets"
import type { TriggerMismatch } from "@/lib/workflow/runtime/trigger-subscriptions"
import { loadEventTargetNames } from "./event-target-names"

const RECENT_EVENTS = 50

const BLOCKED = {
  "account-missing": "accountMissing",
  "account-paused": "accountPaused",
  "plugin-missing": "pluginMissing",
} as const

/** The conditions an integration trigger can have; the panel words each one. */
const WORKFLOW_REASONS: Record<
  string,
  "otherIntegration" | "otherAccount" | "otherEventType" | "otherResource"
> = {
  pluginId: "otherIntegration",
  integrationId: "otherIntegration",
  accountId: "otherAccount",
  eventTypes: "otherEventType",
  resourceKind: "otherResource",
  resourceId: "otherResource",
}

const BOT_REASONS = {
  not_listening: "otherEventType",
  runs_elsewhere: "runsElsewhere",
  disabled: "disabled",
  needs_setup: "needsSetup",
  paused: "paused",
  not_ready: "notReady",
  installed_later: "installedLater",
  other_workspace: "otherWorkspace",
  disarmed: "disarmed",
  other_account: "otherAccount",
  self_produced: "selfProduced",
  depth_exceeded: "depthExceeded",
  conversation_paused: "conversationPaused",
  conversation_cancelled: "conversationCancelled",
} as const satisfies Record<
  Exclude<BotEventSkipReason, `input:${string}` | `condition:${string}`>,
  string
>

const INBOX_REASONS = {
  "no-subscription": "noSubscription",
  "no-view": "noView",
  "view-missing": "viewMissing",
  "view-event-type": "viewEventType",
  "missing-fields": "missingFields",
} as const

interface Preview {
  event: IntegrationEventRow
  targets: IntegrationEventTargets
  names: ReadonlyMap<string, string>
}

async function loadPreview(event: IntegrationEventRow): Promise<Preview> {
  const targets = await resolveIntegrationEventTargets(integrationEventEnvelope(event))
  const names = await loadEventTargetNames({
    workflows: [
      ...targets.workflow.targets,
      ...targets.workflow.refused.map(({ trigger }) => trigger),
    ].map(({ workflowId }) => workflowId),
    bots: targets.bots.recipients.map(({ installationId }) => installationId),
  })
  return { event, targets, names }
}

export interface EventRecipientsPreviewProps {
  accounts: readonly IntegrationAccountRow[]
  eventLabel: (event: IntegrationEventRow) => string
  inboxViewLabel: (event: IntegrationEventRow, viewId: string) => string
}

/**
 * Who would get a received event if it arrived now, and why the others would
 * not. It asks the functions a real delivery asks, and hands the event to
 * nobody.
 */
export function EventRecipientsPreview({
  accounts,
  eventLabel,
  inboxViewLabel,
}: EventRecipientsPreviewProps) {
  const t = useTranslations("integrations")
  const events = useLiveQuery(
    () => getDb().integrationEvents.orderBy("receivedAt").reverse().limit(RECENT_EVENTS).toArray(),
    []
  )
  const [selected, setSelected] = useState<IntegrationEventRow>()
  const [preview, setPreview] = useState<Preview | "loading" | "error">()
  /** Only the latest choice may show its answer. */
  const latest = useRef(0)

  if (!events || (events.length === 0 && accounts.length === 0)) return null

  async function show(event: IntegrationEventRow | undefined) {
    const request = ++latest.current
    setSelected(event)
    setPreview(event && "loading")
    if (!event) return
    const next = await loadPreview(event).catch(() => "error" as const)
    if (latest.current === request) setPreview(next)
  }

  // A selected event that newer ones pushed out of the list keeps its option.
  const options =
    selected && !events.some(({ id }) => id === selected.id) ? [...events, selected] : events

  return (
    <SettingsBlock
      icon={<RouteIcon />}
      title={t("eventPreview.title")}
      description={t("eventPreview.description")}
      headingLevel={2}
      contentClassName="space-y-3"
    >
      {options.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("eventPreview.empty")}</p>
      ) : (
        <div className="space-y-2">
          <Label htmlFor="integration-event-preview">{t("eventPreview.event")}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              id="integration-event-preview"
              wrapperClassName="min-w-0 max-w-full flex-1"
              value={selected?.id ?? ""}
              onChange={({ target }) => void show(options.find(({ id }) => id === target.value))}
            >
              <option value="">{t("eventPreview.select")}</option>
              {options.map((event) => (
                <option key={event.id} value={event.id}>
                  {[
                    eventLabel(event),
                    event.resource && (event.resource.name ?? event.resource.id),
                    accounts.find(({ id }) => id === event.accountId)?.label,
                    new Date(event.receivedAt).toLocaleString(),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </option>
              ))}
            </NativeSelect>
            {selected && (
              <Button
                size="sm"
                variant="outline"
                disabled={preview === "loading"}
                onClick={() => void show(selected)}
              >
                {t("eventPreview.refresh")}
              </Button>
            )}
          </div>
        </div>
      )}
      <div role="status" className="space-y-3 text-sm">
        {preview === "loading" && (
          <p className="text-muted-foreground">{t("eventPreview.loading")}</p>
        )}
        {preview === "error" && <p className="text-destructive">{t("eventPreview.error")}</p>}
        {typeof preview === "object" && (
          <Recipients preview={preview} inboxViewLabel={inboxViewLabel} />
        )}
      </div>
    </SettingsBlock>
  )
}

function Recipients({
  preview: { event, targets, names },
  inboxViewLabel,
}: {
  preview: Preview
  inboxViewLabel: EventRecipientsPreviewProps["inboxViewLabel"]
}) {
  const t = useTranslations("integrations")

  const workflowName = (id: string) =>
    t("failedEvents.targets.workflow", { name: names.get(id) ?? id })
  const botName = (id: string) => t("failedEvents.targets.bots", { name: names.get(id) ?? id })

  function workflowReason({ field }: TriggerMismatch): string {
    const reason = WORKFLOW_REASONS[field]
    return reason
      ? t(`eventPreview.reasons.${reason}`)
      : t("eventPreview.reasons.condition", { condition: field })
  }

  function botReason(reason: BotEventSkipReason): string {
    if (reason.startsWith("input:")) return t("eventPreview.reasons.noInput")
    if (reason.startsWith("condition:")) {
      const condition = reason.slice("condition:".length).replace(/^match:/, "")
      return t("eventPreview.reasons.condition", { condition })
    }
    return t(`eventPreview.reasons.${BOT_REASONS[reason as keyof typeof BOT_REASONS]}`)
  }

  const taken = [
    ...targets.workflow.targets.map(({ workflowId }) => workflowName(workflowId)),
    ...targets.bots.recipients.flatMap(({ installationId, reason }) =>
      reason ? [] : [botName(installationId)]
    ),
    ...(targets.issues.refreshes ? [t("failedEvents.consumers.issues")] : []),
    ...targets.inbox.targets.map(({ projectionId, title }) =>
      t("eventPreview.conversation", { view: inboxViewLabel(event, projectionId), title })
    ),
  ]
  // One line per name: a workflow or Bot with several triggers can take an
  // event more than once, and each time is a run of its own.
  const times = new Map<string, number>()
  for (const name of taken) times.set(name, (times.get(name) ?? 0) + 1)

  // What takes the event with one trigger is not also listed for the others.
  const refused = new Set(
    [
      ...targets.workflow.refused.map(({ trigger, mismatch }) => ({
        name: workflowName(trigger.workflowId),
        reason: mismatch && workflowReason(mismatch),
      })),
      ...targets.bots.recipients.map(({ installationId, reason }) => ({
        name: botName(installationId),
        reason: reason && botReason(reason),
      })),
      ...targets.inbox.refused.map(({ reason, projectionId }) => ({
        name: projectionId
          ? t("failedEvents.targets.inbox", { name: inboxViewLabel(event, projectionId) })
          : t("failedEvents.consumers.inbox"),
        reason: t(`eventPreview.reasons.${INBOX_REASONS[reason]}`),
      })),
    ].flatMap(({ name, reason }) => (reason && !times.has(name) ? [`${name}: ${reason}`] : []))
  )

  return (
    <>
      {targets.blocked && <p>{t(`eventPreview.blocked.${BLOCKED[targets.blocked]}`)}</p>}
      {times.size === 0 ? (
        <p>{t("eventPreview.nobody")}</p>
      ) : (
        <div className="space-y-1">
          <h3 className="font-medium">{t("eventPreview.recipients")}</h3>
          <ul className="space-y-0.5 text-xs">
            {[...times].map(([name, count]) => (
              <li key={name} className="break-words">
                {count > 1 ? t("eventPreview.times", { name, count }) : name}
              </li>
            ))}
          </ul>
        </div>
      )}
      {refused.size > 0 && (
        <div className="space-y-1">
          <h3 className="font-medium">{t("eventPreview.others")}</h3>
          <ul className="max-h-64 space-y-0.5 overflow-y-auto text-xs text-muted-foreground">
            {[...refused].map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}
