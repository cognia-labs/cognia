"use client"

import { useTranslations } from "next-intl"
import { Lock, ShieldAlert, ShieldCheck } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface ExecutionBoundaryIdentity {
  memberLabel: string
  partitionKey: string
  lockedHostId: string
}

export interface ExecutionBoundaryStanding {
  revision: number
  remainingSeconds: number
  frozen?: boolean
}

export interface ExecutionBoundaryBudget {
  remainingTokensLabel: string
  activeRuns: number
  maxRuns: number
}

export interface ExecutionBoundaryVolume {
  usedGib: string
  limitGib: string
  inodePercent: number
}

export interface ExecutionBoundaryCardProps {
  identity: ExecutionBoundaryIdentity
  standing: ExecutionBoundaryStanding
  budget: ExecutionBoundaryBudget
  volume: ExecutionBoundaryVolume
  multiTenantOrgMode?: boolean
  selectedDesktopKind?: "org_desktop" | "assist_guest" | "local_cua"
  onSelectDesktopKind?: (kind: "org_desktop" | "assist_guest") => void
  className?: string
}

/**
 * Pre-send Execution Boundary & Cross-Host Budget card (ADR-0272 §8.1).
 * Displays verified identity partition, locked homeHost (no silent migration),
 * cross-Host token/concurrency budget, private encrypted volume pressure,
 * live Q1 30s standing lease countdown, and disables local CUA pass-through
 * in multi-tenant organization sessions.
 */
export function ExecutionBoundaryCard({
  identity,
  standing,
  budget,
  volume,
  multiTenantOrgMode = true,
  selectedDesktopKind = "org_desktop",
  onSelectDesktopKind,
  className,
}: ExecutionBoundaryCardProps) {
  const t = useTranslations("multiUserIsolation.chat")
  const standingFrozen = standing.frozen ?? false

  return (
    <section
      aria-label={t("boundaryTitle")}
      className={cn(
        "rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs",
        className
      )}
    >
      <div className="flex items-center justify-between gap-2 pb-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          {standingFrozen ? (
            <ShieldAlert className="size-3.5 text-destructive" aria-hidden="true" />
          ) : (
            <ShieldCheck className="size-3.5 text-success-ink" aria-hidden="true" />
          )}
          <span>{t("boundaryTitle")}</span>
        </div>
        <Badge variant={standingFrozen ? "destructive" : "secondary"} className="text-[11px]">
          {standingFrozen
            ? t("standingFrozen")
            : t("standingBadge", {
                rev: standing.revision,
                seconds: standing.remainingSeconds,
              })}
        </Badge>
      </div>

      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="text-[11px] text-muted-foreground">{t("identityLabel")}</dt>
          <dd className="mt-0.5 text-xs font-medium">
            {identity.memberLabel} ·{" "}
            <span className="font-mono text-[11px]">{identity.partitionKey}</span>
          </dd>
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <Lock className="size-3" aria-hidden="true" />
            <span>{t("lockedHostLabel")}</span>
          </dt>
          <dd className="mt-0.5 font-mono text-xs font-medium">{identity.lockedHostId}</dd>
          {multiTenantOrgMode ? (
            <p className="mt-0.5 text-[10.5px] text-muted-foreground">{t("lockedHostHint")}</p>
          ) : null}
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="text-[11px] text-muted-foreground">{t("budgetLabel")}</dt>
          <dd className="mt-0.5 text-xs font-medium tabular-nums">
            {t("budgetValue", {
              remainingTokens: budget.remainingTokensLabel,
              activeRuns: budget.activeRuns,
              maxRuns: budget.maxRuns,
            })}
          </dd>
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="text-[11px] text-muted-foreground">{t("volumeLabel")}</dt>
          <dd className="mt-0.5 text-xs font-medium tabular-nums">
            {t("volumeValue", {
              usedGib: volume.usedGib,
              limitGib: volume.limitGib,
              inodePercent: volume.inodePercent,
            })}
          </dd>
        </div>
      </dl>

      {multiTenantOrgMode ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={selectedDesktopKind === "org_desktop" ? "default" : "outline"}
              onClick={() => onSelectDesktopKind?.("org_desktop")}
            >
              {t("dedicatedCloudDesktop")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={selectedDesktopKind === "assist_guest" ? "default" : "outline"}
              onClick={() => onSelectDesktopKind?.("assist_guest")}
            >
              {t("isolatedAssistGuest")}
            </Button>
          </div>
          <span className="text-[11px] text-muted-foreground">
            {t("localComputerUseForbidden")}
          </span>
        </div>
      ) : null}
    </section>
  )
}
