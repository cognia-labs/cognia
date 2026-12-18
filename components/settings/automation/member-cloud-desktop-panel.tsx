"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { AlertCircle, CheckCircle2, Lock, ShieldAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ManagedDesktopLifecycleStage } from "@/lib/collab/multi-user-isolation"
import { cn } from "@/lib/utils"

export interface MemberCloudDesktopPanelProps {
  allocationId: string
  stage: ManagedDesktopLifecycleStage
  quoteTotalLabel: string
  cleanupErrorCode?: string
  a12IntegrityOk?: boolean
  canAccessPlatformOps?: boolean
  onDisconnect?: () => void
  onFreezePause?: () => void
  onReclaimDestroy?: () => void
  className?: string
}

/**
 * Three-way separated desktop panel (ADR-0272 §7.1–§7.2 / §8.1 / Page 06):
 * 1. My Org Dedicated Cloud Desktop (quote consent, 8-state lifecycle, explicit 404 cleanup hold)
 * 2. Personal Local Docker CUA (`client.local` lock + A12 8-attribute integrity status)
 * 3. Platform Ops (18-field pool & provider credentials gated to trusted Platform Ops)
 */
export function MemberCloudDesktopPanel({
  allocationId,
  stage,
  quoteTotalLabel,
  cleanupErrorCode,
  a12IntegrityOk = true,
  canAccessPlatformOps = false,
  onDisconnect,
  onFreezePause,
  onReclaimDestroy,
  className,
}: MemberCloudDesktopPanelProps) {
  const t = useTranslations("multiUserIsolation.desktop")
  const [tab, setTab] = useState<"org" | "local" | "ops">("org")
  const [consented, setConsented] = useState(false)

  return (
    <section
      aria-label={t("title")}
      className={cn(
        "rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs",
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <h3 className="text-xs font-semibold">{t("title")}</h3>
        <div className="flex flex-wrap gap-1.5" role="tablist">
          <Button
            type="button"
            role="tab"
            aria-selected={tab === "org"}
            size="sm"
            variant={tab === "org" ? "default" : "outline"}
            onClick={() => setTab("org")}
          >
            {t("tabOrgDesktop")}
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={tab === "local"}
            size="sm"
            variant={tab === "local" ? "default" : "outline"}
            onClick={() => setTab("local")}
          >
            {t("tabLocalCua")}
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={tab === "ops"}
            size="sm"
            variant={tab === "ops" ? "default" : "outline"}
            onClick={() => setTab("ops")}
          >
            {t("tabPlatformOps")}
          </Button>
        </div>
      </div>

      {tab === "org" ? (
        <div className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 p-2.5">
            <div>
              <span className="font-mono font-semibold">{allocationId}</span>
              <span className="ml-2 text-muted-foreground">{t("quoteTotalLabel")}</span>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="secondary" className="font-mono text-[11px]">
                {stage}
              </Badge>
              <span className="font-mono font-semibold">{quoteTotalLabel}</span>
            </div>
          </div>

          <label className="flex items-start gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={consented}
              onChange={(event) => setConsented(event.target.checked)}
              className="mt-0.5"
            />
            <span>{t("quoteConsentLabel")}</span>
          </label>

          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onDisconnect}>
              {t("disconnectKeepsBilling")}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={onFreezePause}>
              {t("freezePause")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={!consented}
              onClick={onReclaimDestroy}
            >
              {t("reclaimDestroy")}
            </Button>
          </div>

          {cleanupErrorCode ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-destructive"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{t("cleanupPendingError", { code: cleanupErrorCode })}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === "local" ? (
        <div className="space-y-2.5 text-xs">
          <p className="text-muted-foreground">{t("localCuaLocked")}</p>
          <div
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-medium",
              a12IntegrityOk
                ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400"
                : "border-destructive/40 bg-destructive/10 text-destructive"
            )}
          >
            {a12IntegrityOk ? (
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
            ) : (
              <ShieldAlert className="size-3.5" aria-hidden="true" />
            )}
            <span>{a12IntegrityOk ? t("a12Verified") : t("a12Tampered")}</span>
          </div>
        </div>
      ) : null}

      {tab === "ops" ? (
        <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 p-3 text-xs text-muted-foreground">
          <Lock className="size-4 shrink-0" aria-hidden="true" />
          <span>
            {t("platformOpsGate")}
            {canAccessPlatformOps ? " (platform_ops)" : ""}
          </span>
        </div>
      ) : null}
    </section>
  )
}
