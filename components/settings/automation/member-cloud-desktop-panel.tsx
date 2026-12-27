"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { AlertCircle, CheckCircle2, Lock, ShieldAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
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
 * Three-way separated desktop panel (ADR-0272 §7.1–§7.2 / §8.1):
 * 1. My Org Dedicated Cloud Desktop (quote consent, 8-state lifecycle, explicit 404 cleanup hold)
 * 2. Personal Local Docker CUA (`client.local` lock + A12 8-attribute integrity status)
 * 3. Platform Ops (18-field pool & provider credentials gated to trusted Platform Ops)
 */
export function MemberCloudDesktopPanel({
  allocationId,
  stage,
  quoteTotalLabel,
  cleanupErrorCode,
  a12IntegrityOk,
  canAccessPlatformOps = false,
  onDisconnect,
  onFreezePause,
  onReclaimDestroy,
  className,
}: MemberCloudDesktopPanelProps) {
  const t = useTranslations("multiUserIsolation.desktop")
  const [consented, setConsented] = useState(false)

  return (
    <section
      aria-label={t("title")}
      className={cn(
        "rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs",
        className
      )}
    >
      <Tabs defaultValue="org" className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold">{t("title")}</h3>
          <TabsList>
            <TabsTrigger value="org">{t("tabOrgDesktop")}</TabsTrigger>
            <TabsTrigger value="local">{t("tabLocalCua")}</TabsTrigger>
            <TabsTrigger value="ops">{t("tabPlatformOps")}</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="org" className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 p-2.5">
            <div>
              <span className="font-mono font-semibold">{allocationId}</span>
              <span className="ml-2 text-muted-foreground">{t("quoteTotalLabel")}</span>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="secondary" className="text-[11px]">
                {t(`stages.${stage}`)}
              </Badge>
              <span className="font-mono font-semibold">{quoteTotalLabel}</span>
            </div>
          </div>

          <label className="flex items-start gap-2 text-xs text-muted-foreground">
            <Checkbox
              disabled={!onReclaimDestroy}
              checked={consented}
              aria-label={t("quoteConsentLabel")}
              onCheckedChange={(checked) => setConsented(checked === true)}
              className="mt-0.5"
            />
            <span>{t("quoteConsentLabel")}</span>
          </label>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!onDisconnect}
              onClick={onDisconnect}
            >
              {t("disconnectKeepsBilling")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!onFreezePause}
              onClick={onFreezePause}
            >
              {t("freezePause")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={!consented || !onReclaimDestroy}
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
        </TabsContent>

        <TabsContent value="local" className="space-y-2.5 text-xs">
          <p className="text-muted-foreground">{t("localCuaLocked")}</p>
          {a12IntegrityOk === undefined ? (
            <p className="text-muted-foreground">{t("a12Unknown")}</p>
          ) : (
            <div
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-medium",
                a12IntegrityOk
                  ? "border-success/30 bg-success/5 text-success-ink"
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
          )}
        </TabsContent>

        <TabsContent value="ops">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 p-3 text-xs text-muted-foreground">
            <div className="flex items-center gap-2">
              <Lock className="size-4 shrink-0" aria-hidden="true" />
              <span>{t("platformOpsGate")}</span>
            </div>
            {canAccessPlatformOps ? (
              <Badge variant="secondary" className="text-[11px]">
                {t("platformOpsAuthorizedBadge")}
              </Badge>
            ) : null}
          </div>
        </TabsContent>
      </Tabs>
    </section>
  )
}
