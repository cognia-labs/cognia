"use client"

import { useTranslations } from "next-intl"
import { Lock, ShieldCheck, ShieldAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

export interface ExecutionBoundaryCardProps {
  memberLabel: string
  partitionKey: string
  lockedHostId: string
  standingRevision: number
  standingRemainingSeconds: number
  standingFrozen?: boolean
  remainingTokensLabel: string
  activeRuns: number
  maxRuns: number
  volumeUsedGib: string
  volumeLimitGib: string
  inodePercent: number
  multiTenantOrgMode?: boolean
  selectedDesktopKind?: "org_desktop" | "assist_guest" | "local_cua"
  onSelectDesktopKind?: (kind: "org_desktop" | "assist_guest") => void
  className?: string
}

/**
 * Pre-send Execution Boundary & Cross-Host Budget card (ADR-0272 §8.1 / Page 01).
 * Displays verified identity partition, locked homeHost (no silent migration),
 * cross-Host token/concurrency budget, private encrypted volume pressure,
 * live Q1 30s standing lease countdown, and disables local CUA pass-through
 * in multi-tenant organization sessions.
 */
export function ExecutionBoundaryCard({
  memberLabel,
  partitionKey,
  lockedHostId,
  standingRevision,
  standingRemainingSeconds,
  standingFrozen = false,
  remainingTokensLabel,
  activeRuns,
  maxRuns,
  volumeUsedGib,
  volumeLimitGib,
  inodePercent,
  multiTenantOrgMode = true,
  selectedDesktopKind = "org_desktop",
  onSelectDesktopKind,
  className,
}: ExecutionBoundaryCardProps) {
  const t = useTranslations("multiUserIsolation.chat")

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
            <ShieldCheck
              className="size-3.5 text-emerald-600 dark:text-emerald-400"
              aria-hidden="true"
            />
          )}
          <span>{t("boundaryTitle")}</span>
        </div>
        <Badge variant={standingFrozen ? "destructive" : "secondary"} className="text-[11px]">
          {standingFrozen
            ? t("standingFrozen")
            : t("standingBadge", {
                rev: standingRevision,
                seconds: standingRemainingSeconds,
              })}
        </Badge>
      </div>

      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="text-[11px] text-muted-foreground">{t("identityLabel")}</dt>
          <dd className="mt-0.5 text-xs font-medium">
            {memberLabel} · <span className="font-mono text-[11px]">{partitionKey}</span>
          </dd>
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <Lock className="size-3" aria-hidden="true" />
            <span>{t("lockedHostLabel")}</span>
          </dt>
          <dd className="mt-0.5 font-mono text-xs font-medium">{lockedHostId}</dd>
          {multiTenantOrgMode ? (
            <p className="mt-0.5 text-[10.5px] text-muted-foreground">{t("lockedHostHint")}</p>
          ) : null}
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="text-[11px] text-muted-foreground">{t("budgetLabel")}</dt>
          <dd className="mt-0.5 text-xs font-medium tabular-nums">
            {t("budgetValue", {
              remainingTokens: remainingTokensLabel,
              activeRuns,
              maxRuns,
            })}
          </dd>
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2">
          <dt className="text-[11px] text-muted-foreground">{t("volumeLabel")}</dt>
          <dd className="mt-0.5 text-xs font-medium tabular-nums">
            {t("volumeValue", {
              usedGib: volumeUsedGib,
              limitGib: volumeLimitGib,
              inodePercent,
            })}
          </dd>
        </div>
      </dl>

      {multiTenantOrgMode ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onSelectDesktopKind?.("org_desktop")}
              className={cn(
                "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                selectedDesktopKind === "org_desktop"
                  ? "border-foreground bg-foreground text-background"
                  : "border-border bg-background text-muted-foreground hover:text-foreground"
              )}
            >
              {t("dedicatedCloudDesktop")}
            </button>
            <button
              type="button"
              onClick={() => onSelectDesktopKind?.("assist_guest")}
              className={cn(
                "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                selectedDesktopKind === "assist_guest"
                  ? "border-foreground bg-foreground text-background"
                  : "border-border bg-background text-muted-foreground hover:text-foreground"
              )}
            >
              {t("isolatedAssistGuest")}
            </button>
          </div>
          <span className="text-[11px] text-muted-foreground">
            {t("localComputerUseForbidden")}
          </span>
        </div>
      ) : null}
    </section>
  )
}
