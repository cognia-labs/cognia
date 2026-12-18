"use client"

import { useTranslations } from "next-intl"
import { Cpu, HardDrive, Monitor, Wallet } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import {
  evaluateFourDimPoolHealth,
  type FourDimPoolSnapshot,
} from "@/lib/collab/multi-user-isolation"
import { cn } from "@/lib/utils"

export interface FourDimQuotaPanelProps {
  snapshot: FourDimPoolSnapshot
  computeSummary: string
  storageSummary: string
  trafficSummary: string
  costSummary: string
  className?: string
}

/**
 * 4-dimension organization quota ledger and interactive-lane protection indicator
 * (ADR-0272 F10/F11/Q3 / Page 05).
 */
export function FourDimQuotaPanel({
  snapshot,
  computeSummary,
  storageSummary,
  trafficSummary,
  costSummary,
  className,
}: FourDimQuotaPanelProps) {
  const t = useTranslations("multiUserIsolation.quotas")
  const health = evaluateFourDimPoolHealth(snapshot)

  const total = Math.max(1, snapshot.totalCpuMillis)
  const sysPct = Math.min(100, Math.round((snapshot.systemReserveCpuMillis / total) * 100))
  const intPct = Math.min(
    100 - sysPct,
    Math.round((snapshot.interactiveReserveCpuMillis / total) * 100)
  )
  const derivedPct = Math.min(
    100 - sysPct - intPct,
    Math.round((snapshot.derivedUsedCpuMillis / total) * 100)
  )

  return (
    <section
      aria-label={t("title")}
      className={cn(
        "rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs",
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
        <div>
          <h3 className="text-xs font-semibold">{t("title")}</h3>
          <p className="text-[11px] text-muted-foreground">{t("unlimitedForbidden")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {health.interactiveLaneAvailable ? (
            <Badge variant="secondary" className="text-[11px]">
              {t("interactiveProtected")}
            </Badge>
          ) : null}
          {health.derivedSaturated ? (
            <Badge variant="outline" className="text-[11px]">
              {t("derivedSaturated")}
            </Badge>
          ) : null}
          {health.storageReadOnlyTriggered ? (
            <Badge variant="destructive" className="text-[11px]">
              {t("storageReadOnly")}
            </Badge>
          ) : null}
        </div>
      </div>

      <div
        role="img"
        aria-label={t("title")}
        className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div className="bg-slate-500" style={{ width: `${sysPct}%` }} />
        <div className="bg-emerald-500" style={{ width: `${intPct}%` }} />
        <div
          className={health.derivedSaturated ? "bg-amber-500" : "bg-sky-500"}
          style={{ width: `${derivedPct}%` }}
        />
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-border/70 bg-muted/40 p-2.5 text-xs">
          <div className="flex items-center gap-1 font-medium">
            <Cpu className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("dimCompute")}</span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-muted-foreground">{computeSummary}</p>
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2.5 text-xs">
          <div className="flex items-center gap-1 font-medium">
            <HardDrive className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("dimStorage")}</span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-muted-foreground">{storageSummary}</p>
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2.5 text-xs">
          <div className="flex items-center gap-1 font-medium">
            <Monitor className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("dimTraffic")}</span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-muted-foreground">{trafficSummary}</p>
        </div>

        <div className="rounded-lg border border-border/70 bg-muted/40 p-2.5 text-xs">
          <div className="flex items-center gap-1 font-medium">
            <Wallet className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("dimCost")}</span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-muted-foreground">{costSummary}</p>
        </div>
      </div>
    </section>
  )
}
