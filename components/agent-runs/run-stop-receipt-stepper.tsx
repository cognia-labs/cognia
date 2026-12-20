"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { AlertTriangle, CheckCircle2, Lock, PauseCircle, Trash2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  resolvePrivateRunProjection,
  type PrivateResourceRole,
} from "@/lib/collab/multi-user-isolation"
import { cn } from "@/lib/utils"

export interface RunStopReceiptModel {
  resourceRef: string
  ownerLabel?: string
  hostId?: string
  stopRequestedAt?: string
  channelsIsolated: boolean
  workerConfirmed: boolean
  workerLost?: boolean
  quotaReleased: boolean
  heldCpuMillis: number
  heldMemoryMib: number
}

export interface RunStopReceiptStepperProps {
  receipt: RunStopReceiptModel
  viewerRole?: PrivateResourceRole
  grantedActions?: readonly string[]
  onPauseCompute?: () => void
  onReclaimCompute?: (mode: "notify_5m" | "emergency_freeze") => void
  className?: string
}

/**
 * ADR-0244 4-stage Stop & Quota Release Receipt stepper + Admin minimal-projection
 * pause/reclaim control (ADR-0272 §3.2 / §5.2).
 */
export function RunStopReceiptStepper({
  receipt,
  viewerRole = "owner_of_resource",
  grantedActions,
  onPauseCompute,
  onReclaimCompute,
  className,
}: RunStopReceiptStepperProps) {
  const t = useTranslations("multiUserIsolation.runs")
  const [confirmOpen, setConfirmOpen] = useState(false)

  const projection = resolvePrivateRunProjection(viewerRole, {
    resourceRef: receipt.resourceRef,
    ownerLabel: receipt.ownerLabel ?? "",
    hostId: receipt.hostId ?? "",
    status: receipt.workerConfirmed ? "completed" : "stop_pending",
    grantedActions,
  })
  const isAdminMinimalProjection = !projection.canViewPrivateContent && projection.canPauseOrReclaim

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
          {isAdminMinimalProjection ? (
            <Badge variant="secondary" className="text-[11px]">
              {t("adminMinimalBadge")}
            </Badge>
          ) : null}
        </div>
        {isAdminMinimalProjection ? (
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
        <li className="rounded-lg border border-success/30 bg-success/5 p-2 text-xs">
          <div className="flex items-center gap-1 font-medium">
            <CheckCircle2 className="size-3.5 text-success-ink" aria-hidden="true" />
            <span>{t("stageRequested")}</span>
          </div>
          {receipt.stopRequestedAt ? (
            <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
              {receipt.stopRequestedAt}
            </p>
          ) : null}
        </li>

        <li
          className={cn(
            "rounded-lg border p-2 text-xs",
            receipt.channelsIsolated
              ? "border-success/30 bg-success/5"
              : "border-border bg-muted/40"
          )}
        >
          <div className="font-medium">{t("stageIsolated")}</div>
        </li>

        <li
          className={cn(
            "rounded-lg border p-2 text-xs",
            receipt.workerConfirmed
              ? "border-success/30 bg-success/5"
              : receipt.workerLost
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-border bg-muted/40"
          )}
        >
          <div className="flex items-center gap-1 font-medium">
            {receipt.workerLost && !receipt.workerConfirmed ? (
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            ) : null}
            <span>
              {receipt.workerConfirmed ? t("stageWorkerConfirmed") : t("stageWorkerLost")}
            </span>
          </div>
        </li>

        <li
          className={cn(
            "rounded-lg border p-2 text-xs",
            receipt.quotaReleased
              ? "border-success/30 bg-success/5"
              : "border-warning/40 bg-warning/10 text-warning-ink"
          )}
        >
          <div className="font-medium">
            {receipt.quotaReleased
              ? t("stageQuotaReleased")
              : t("stageQuotaHeld", {
                  cpuMillis: receipt.heldCpuMillis,
                  memoryMib: receipt.heldMemoryMib,
                })}
          </div>
        </li>
      </ol>

      {confirmOpen ? (
        <div
          role="alertdialog"
          aria-label={t("reclaimConfirmTitle", { resourceRef: receipt.resourceRef })}
          className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
        >
          <div className="text-xs font-semibold text-destructive">
            {t("reclaimConfirmTitle", { resourceRef: receipt.resourceRef })}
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
