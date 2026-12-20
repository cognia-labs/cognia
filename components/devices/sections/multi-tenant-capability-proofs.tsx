"use client"

import { useTranslations } from "next-intl"
import { Ban, CheckCircle2, Clock, ShieldAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import type {
  F14CapabilityPath,
  F14CapabilityProofSummary,
} from "@/lib/collab/multi-user-isolation"
import { cn } from "@/lib/utils"

export interface MultiTenantCapabilityProofsProps {
  deploymentMode: "single-user" | "multi-tenant"
  proofs: readonly F14CapabilityProofSummary[]
  className?: string
}

const PATH_KEY_MAP: Record<F14CapabilityPath, string> = {
  processReady: "pathProcessReady",
  personalExecution: "pathPersonalExecution",
  workspaceExecution: "pathWorkspaceExecution",
  memberDesktop: "pathMemberDesktop",
  assistance: "pathAssistance",
}

/**
 * Displays deployment trust mode (`single-user` vs `multi-tenant`) and the five
 * independent time-bounded F14 live capability proofs (ADR-0272 F01/F14).
 */
export function MultiTenantCapabilityProofs({
  deploymentMode,
  proofs,
  className,
}: MultiTenantCapabilityProofsProps) {
  const t = useTranslations("multiUserIsolation.devices")

  return (
    <section
      aria-label={t("capabilityProofsTitle")}
      className={cn(
        "rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs",
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
        <h3 className="text-xs font-semibold">{t("capabilityProofsTitle")}</h3>
        <Badge
          variant={deploymentMode === "multi-tenant" ? "default" : "secondary"}
          className="text-[11px]"
        >
          {deploymentMode === "multi-tenant" ? t("modeMultiTenant") : t("modeSingleUser")}
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
        {proofs.map((proof) => {
          const pathLabel = t(PATH_KEY_MAP[proof.path])
          const isOk = proof.status === "verified"
          return (
            <div
              key={proof.path}
              className={cn(
                "rounded-lg border p-2.5 text-xs",
                isOk
                  ? "border-success/30 bg-success/5"
                  : proof.status === "drifted"
                    ? "border-destructive/40 bg-destructive/10"
                    : proof.status === "expired"
                      ? "border-warning/40 bg-warning/10"
                      : "border-border bg-muted/40"
              )}
            >
              <div className="flex items-center justify-between gap-1 font-medium">
                <span>{pathLabel}</span>
                {isOk ? (
                  <CheckCircle2 className="size-3.5 text-success-ink" aria-hidden="true" />
                ) : proof.status === "drifted" ? (
                  <ShieldAlert className="size-3.5 text-destructive" aria-hidden="true" />
                ) : proof.status === "expired" ? (
                  <Clock className="size-3.5 text-warning-ink" aria-hidden="true" />
                ) : (
                  <Ban className="size-3.5 text-muted-foreground" aria-hidden="true" />
                )}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {proof.status === "verified"
                  ? t("statusVerified", { seconds: proof.remainingSeconds })
                  : proof.status === "drifted"
                    ? t("statusDrifted")
                    : proof.status === "expired"
                      ? t("statusExpired")
                      : t("statusUnconfigured")}
              </div>
              <div className="mt-1 truncate font-mono text-[10.5px] text-muted-foreground">
                {proof.provider}
              </div>
              {proof.refusalCode ? (
                <div className="mt-1 font-mono text-[10.5px] text-destructive">
                  {proof.refusalCode}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </section>
  )
}
