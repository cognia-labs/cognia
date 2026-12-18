"use client"

import { useTranslations } from "next-intl"
import { Archive, Bot, UserCheck } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface QuarantinedPartitionEntry {
  partitionKey: string
  memberName: string
  daysRemaining: number
}

export interface PausedServicePrincipalEntry {
  serviceId: string
  displayName: string
  formerOwnerName: string
  workspaceName: string
  budgetLabel: string
}

export interface OffboardingQuarantinePanelProps {
  previewMemberName?: string
  quarantinedPartitions: readonly QuarantinedPartitionEntry[]
  pausedServicePrincipals: readonly PausedServicePrincipalEntry[]
  onAssignNewOwner?: (serviceId: string) => void
  className?: string
}

/**
 * Q2 30-day offboarding quarantine preview & queue + Team Service Principals
 * auto-pause & handoff (ADR-0272 §3.2 / §6 / Q2 / Pages 08 & 12).
 */
export function OffboardingQuarantinePanel({
  previewMemberName,
  quarantinedPartitions,
  pausedServicePrincipals,
  onAssignNewOwner,
  className,
}: OffboardingQuarantinePanelProps) {
  const t = useTranslations("multiUserIsolation.org")

  return (
    <div className={cn("space-y-3", className)}>
      <section
        aria-label={t("offboardingTitle")}
        className="rounded-xl border border-border bg-card p-3.5 text-xs text-card-foreground shadow-xs"
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <Archive className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <h3>{t("offboardingTitle")}</h3>
        </div>

        {previewMemberName ? (
          <p className="mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-amber-900 dark:text-amber-200">
            {t("offboardingPreviewBody", { memberName: previewMemberName })}
          </p>
        ) : null}

        <ul className="mt-2.5 space-y-2">
          {quarantinedPartitions.map((entry) => (
            <li
              key={entry.partitionKey}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2"
            >
              <div>
                <span className="font-medium">{entry.memberName}</span>
                <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                  {entry.partitionKey}
                </span>
              </div>
              <Badge variant="outline">{t("quarantineBadge", { days: entry.daysRemaining })}</Badge>
            </li>
          ))}
        </ul>

        <p className="mt-2 text-[11px] text-muted-foreground">{t("reentryHint")}</p>
      </section>

      <section
        aria-label={t("servicePrincipalTitle")}
        className="rounded-xl border border-border bg-card p-3.5 text-xs text-card-foreground shadow-xs"
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <Bot className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <h3>{t("servicePrincipalTitle")}</h3>
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">{t("noPrivateDataTransfer")}</p>

        <ul className="mt-2.5 space-y-2">
          {pausedServicePrincipals.map((sp) => (
            <li
              key={sp.serviceId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2"
            >
              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-semibold">{sp.serviceId}</span>
                  <span>{sp.displayName}</span>
                  <Badge variant="outline">{t("servicePrincipalPaused")}</Badge>
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {sp.formerOwnerName} · {sp.workspaceName} · {sp.budgetLabel}
                </div>
              </div>
              <Button type="button" size="sm" onClick={() => onAssignNewOwner?.(sp.serviceId)}>
                <UserCheck className="mr-1 size-3" aria-hidden="true" />
                {t("servicePrincipalHandoff")}
              </Button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
