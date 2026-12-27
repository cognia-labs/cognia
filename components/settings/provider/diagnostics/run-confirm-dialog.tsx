"use client"

import { useTranslations } from "next-intl"
import { ActivityIcon } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import { formatCostUsd } from "@/lib/provider-diagnostics/format"
import type { ResolvedProviderDiagnosticTarget } from "@/lib/provider-diagnostics/service"
import { useCredentialText } from "./use-credential-text"

export interface RunConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Exactly the targets that run on confirm. */
  targets: ResolvedProviderDiagnosticTarget[]
  /** Total requests the run will issue, mode multiplier already applied. */
  requestCount: number
  estimatedCostUsd: number
  /** At least one target is billable with no published price. */
  unknownCost: boolean
  /** None of the targets costs anything. */
  free: boolean
  limits: { maxOutputTokens: number; maxRequestsPerJob: number; maxEstimatedCostUsd: number }
  onConfirm: () => void
}

/**
 * Spend gate in front of every diagnostic run.
 *
 * Shown even for a free probe: the point is that the user always sees the
 * request count and the ceiling before anything leaves the machine, so "free"
 * and "paid" differ in the numbers, not in whether a confirmation appears.
 */
export function RunConfirmDialog({
  open,
  onOpenChange,
  targets,
  requestCount,
  estimatedCostUsd,
  unknownCost,
  free,
  limits,
  onConfirm,
}: RunConfirmDialogProps) {
  const t = useTranslations("providers.diagnostics")
  const credentialText = useCredentialText()

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}>
        <DecisionDialogHeader tone={free ? "info" : "warning"} icon={<ActivityIcon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("confirm.title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("confirm.description", {
              requests: requestCount,
              cost: free
                ? t("confirm.freeCost")
                : unknownCost
                  ? t("confirm.unknownCost")
                  : formatCostUsd(estimatedCostUsd),
            })}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogBody>
          <DecisionSurfaceBox>
            <ul className="max-h-40 space-y-1.5 overflow-y-auto border-b px-3 py-2.5 text-xs">
              {targets.map((target) => (
                <li key={target.id} className="min-w-0 break-words">
                  <span className="font-medium">{target.modelId ?? t("composer.probe")}</span>
                  <span className="block text-muted-foreground">
                    {target.endpoint
                      ? `${target.endpoint} · ${credentialText(target.credentialFingerprint)}`
                      : t("composer.endpointResolvedByHost")}
                  </span>
                </li>
              ))}
            </ul>
            <div className="space-y-1 px-3 py-2.5 text-xs">
              <p>
                {t("confirm.limits", {
                  tokens: limits.maxOutputTokens,
                  requests: limits.maxRequestsPerJob,
                  budget: limits.maxEstimatedCostUsd,
                })}
              </p>
              <p className="text-muted-foreground">
                {targets.every((target) => target.capability === "probe")
                  ? t("confirm.probeRetries")
                  : t("confirm.noFallback")}
              </p>
            </div>
          </DecisionSurfaceBox>
        </DecisionDialogBody>
        <DecisionDialogFooter>
          <AlertDialogCancel>{t("confirm.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>
            {free ? t("confirm.runFree") : t("confirm.runPaid")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
