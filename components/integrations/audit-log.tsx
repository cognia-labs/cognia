"use client"

import { useFormatter, useNow, useTranslations } from "next-intl"

import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { cn } from "@/lib/utils"
import type { IntegrationAuditEntry } from "@cognia/plugin-contract/types/plugin/plugin-integration"

import {
  integrationEntryOf,
  useIntegrationLabels,
  type IntegrationEntry,
} from "./integration-labels"

const KINDS = {
  "github.token.added": "tokenAdded",
  "github.token.renewed": "tokenRenewed",
  "github.token.removed": "tokenRemoved",
  "github.token.refused": "tokenRefused",
  "github.token.restored": "tokenRestored",
  "github.credentials.cleared": "credentialsCleared",
  "github.delivery.redelivery": "deliveryRecovered",
  "github.delivery.unclaimed": "deliveryUnclaimed",
} as const

const ACTION_STEPS = {
  queued: "actionQueued",
  approved: "actionApproved",
  cancelled: "actionCancelled",
  fenced: "actionFenced",
} as const

export interface AuditLogProps {
  audit: IntegrationAuditEntry[]
  accounts: readonly IntegrationAccountRow[]
  entries: readonly IntegrationEntry[]
}

/** What happened through the accounts, newest first, a heading for each day. */
export function AuditLog({ audit, accounts, entries }: AuditLogProps) {
  const t = useTranslations("integrations.audit")
  const format = useFormatter()
  const labels = useIntegrationLabels()
  const now = useNow({ updateInterval: 60_000 })

  if (!audit.length)
    return <p className="text-sm text-pretty text-muted-foreground">{t("empty")}</p>

  function text(record: IntegrationAuditEntry): string {
    const known = KINDS[record.kind as keyof typeof KINDS]
    if (known) return t(`kinds.${known}`)
    const entry = integrationEntryOf(entries, record)
    if (record.kind.startsWith("event."))
      return t("kinds.event", { event: labels.event(entry, record.kind.slice("event.".length)) })
    const [scope, id, step] = record.kind.split(".")
    const action = entry?.definition.actions.find((candidate) => candidate.id === id)
    if (scope !== "action" || !id) return record.kind
    const name = labels.action(action, id)
    const taken = ACTION_STEPS[step as keyof typeof ACTION_STEPS]
    return t(`kinds.${taken ?? "action"}`, { action: name })
  }

  function heading(at: Date): string {
    const daysAgo = Math.round(
      (new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000
    )
    if (daysAgo === 0) return t("today")
    return daysAgo === 1 ? t("yesterday") : format.dateTime(at, { dateStyle: "medium" })
  }

  const days: { heading: string; records: IntegrationAuditEntry[] }[] = []
  for (const record of audit) {
    const day = heading(new Date(record.createdAt))
    if (days.at(-1)?.heading !== day) days.push({ heading: day, records: [] })
    days.at(-1)!.records.push(record)
  }

  return (
    <div className="grid gap-5">
      {days.map((day) => (
        <section key={day.heading} aria-label={day.heading}>
          <h2 className="mb-1 text-xs font-medium text-muted-foreground">{day.heading}</h2>
          <ul className="divide-y divide-foreground/6">
            {day.records.map((record) => {
              const account = accounts.find(({ id }) => id === record.accountId)?.label
              const failed = record.outcome === "failed" || record.outcome === "denied"
              return (
                <li
                  key={record.id}
                  className="grid grid-cols-[3.25rem_minmax(0,1fr)_auto] items-baseline gap-3 py-2 text-[13px]"
                >
                  <time dateTime={record.createdAt} className="text-muted-foreground tabular-nums">
                    {format.dateTime(new Date(record.createdAt), {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </time>
                  <span className="[overflow-wrap:anywhere]">
                    {text(record)}
                    {account && <span className="text-muted-foreground"> · {account}</span>}
                  </span>
                  <span
                    className={cn(
                      "whitespace-nowrap text-muted-foreground",
                      failed && "text-destructive"
                    )}
                  >
                    {t(`outcome.${record.outcome}`)}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}
