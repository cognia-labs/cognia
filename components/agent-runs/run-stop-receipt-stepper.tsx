"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { AlertTriangle, CheckCircle2, Lock, PauseCircle, Trash2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface RunStopReceiptStepperProps {
  resourceRef: string
  stopRequestedAt?: string
  channelsIsolated: boolean
  workerConfirmed: boolean
  workerLost?: boolean
  quotaReleased: boolean
  heldCpuMillis: number
  heldMemoryMib: number
  adminMinimalProjection?: boolean
  onPauseCompute?: () => void
  onReclaimCompute?: (mode: "notify_5m" | "emergency_freeze") => void
  className?: string
}

/**
 * ADR-0244 4-stage Stop & Quota Release Receipt stepper + Admin minimal-projection
 * pause/reclaim control (ADR-0272 §3.2 / §5.2 / Page 02).
 */
export function RunStopReceiptStepper({
  resourceRef,
  stopRequestedAt,
  channelsIsolated,
  workerConfirmed,
  workerLost = false,
  quotaReleased,
  heldCpuMillis,
  heldMemoryMib,
  adminMinimalProjection = false,
  onPauseCompute,
  onReclaimCompute,
  className,
}: RunStopReceiptStepperProps) {
  const t = useTranslations("multiUserIsolation.runs")
  const [confirmOpen, setConfirmOpen] = useState(false)

  return (
    <section
      aria-label={t("stopStepperTitle")}
      className={cn(
        "rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs",
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold">{t("stopStepperTitle")}</h3>
          {adminMinimalProjection ? (
            <Badge variant="secondary" className="text-[11px]">
              {t("adminMinimalBadge")}
            </Badge>
          ) : null}
        </div>
        {adminMinimalProjection ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" size="sm" variant="outline" disabled>
              <Lock className="mr-1 size-3" aria-hidden="true" />
              {t("adminViewContentForbidden")}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={onPauseCompute}>
              <PauseCircle className="mr-1 size-3" aria-hidden="true" />
              {t("adminPause")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() => setConfirmOpen(true)}
            >
              <Trash2 className="mr-1 size-3" aria-hidden="true" />
              {t("adminReclaim")}
            </Button>
          </div>
        ) : null}
      </div>

      <ol className="grid grid-cols-1 gap-2 sm:grid-cols-4">
        <li className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-2 text-xs">
          <div className="flex items-center gap-1 font-medium">
            <CheckCircle2 className="size-3.5 text-emerald-600" aria-hidden="true" />
            <span>{t("stageRequested")}</span>
          </div>
          {stopRequestedAt ? (
            <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{stopRequestedAt}</p>
          ) : null}
        </li>

        <li
          className={cn(
            "rounded-lg border p-2 text-xs",
            channelsIsolated
              ? "border-emerald-500/30 bg-emerald-500/5"
              : "border-border bg-muted/40"
          )}
        >
          <div className="font-medium">{t("stageIsolated")}</div>
        </li>

        <li
          className={cn(
            "rounded-lg border p-2 text-xs",
            workerConfirmed
              ? "border-emerald-500/30 bg-emerald-500/5"
              : workerLost
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-border bg-muted/40"
          )}
        >
          <div className="flex items-center gap-1 font-medium">
            {workerLost && !workerConfirmed ? (
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            ) : null}
            <span>{workerConfirmed ? t("stageWorkerConfirmed") : t("stageWorkerLost")}</span>
          </div>
        </li>

        <li
          className={cn(
            "rounded-lg border p-2 text-xs",
            quotaReleased
              ? "border-emerald-500/30 bg-emerald-500/5"
              : "border-amber-500/40 bg-amber-500/10"
          )}
        >
          <div className="font-medium">
            {quotaReleased
              ? t("stageQuotaReleased")
              : t("stageQuotaHeld", {
                  cpuMillis: heldCpuMillis,
                  memoryMib: heldMemoryMib,
                })}
          </div>
        </li>
      </ol>

      {confirmOpen ? (
        <div
          role="alertdialog"
          aria-label={t("reclaimConfirmTitle", { resourceRef })}
          className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
        >
          <div className="text-xs font-semibold text-destructive">
            {t("reclaimConfirmTitle", { resourceRef })}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t("reclaimConfirmBody")}</p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() => {
                onReclaimCompute?.("notify_5m")
                setConfirmOpen(false)
              }}
            >
              {t("reclaimConfirmAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                onReclaimCompute?.("emergency_freeze")
                setConfirmOpen(false)
              }}
            >
              {t("reclaimEmergencyFreeze")}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmOpen(false)}>
              {t("cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
