"use client"

import { AlertTriangle, Info, Shield, ShieldAlert, ShieldCheck, Terminal } from "lucide-react"
import { useRef, useState } from "react"
import { useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
  type DecisionTone,
} from "@/components/shared/decision-dialog-shell"
import type { TaskConfirmationRequest } from "@/types/scheduler"

export interface TaskConfirmationDialogProps {
  confirmation: TaskConfirmationRequest | null
  open: boolean
  onConfirm: () => void
  onCancel: () => void
  loading?: boolean
}

export function TaskConfirmationDialog({
  confirmation,
  open,
  onConfirm,
  onCancel,
  loading = false,
}: TaskConfirmationDialogProps) {
  const t = useTranslations("scheduler")
  const [understoodForId, setUnderstoodForId] = useState<string | null>(null)
  const confirmedRef = useRef(false)

  if (!confirmation) return null

  const understood = understoodForId === confirmation.confirmation_id
  const isCritical = confirmation.risk_level === "critical"
  const isHighRisk = confirmation.risk_level === "high" || isCritical

  const operationLabelMap: Record<string, string> = {
    create: t("operationCreate"),
    update: t("operationUpdate"),
    delete: t("operationDelete"),
    enable: t("operationEnable"),
    run_now: t("operationRunNow"),
  }
  const operationLabel = operationLabelMap[confirmation.operation] || t("operationDefault")

  const tone: DecisionTone =
    confirmation.risk_level === "critical" || confirmation.risk_level === "high"
      ? "danger"
      : confirmation.risk_level === "medium"
        ? "warning"
        : confirmation.risk_level === "low"
          ? "success"
          : "info"

  const getRiskIcon = () => {
    switch (confirmation.risk_level) {
      case "low":
        return <ShieldCheck />
      case "medium":
        return <Shield />
      case "high":
        return <ShieldAlert />
      case "critical":
        return <AlertTriangle />
      default:
        return <Info />
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(isOpen) => {
        if (isOpen) return
        if (confirmedRef.current) {
          confirmedRef.current = false
          return
        }
        onCancel()
      }}
    >
      <AlertDialogContent className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader
          tone={tone}
          icon={getRiskIcon()}
          badge={
            <DecisionPill tone={tone}>{t(`riskLevels.${confirmation.risk_level}`)}</DecisionPill>
          }
          meta={
            <>
              {(confirmation.target_task_id || confirmation.task_id) && (
                <DecisionPill mono>
                  {confirmation.target_task_id || confirmation.task_id}
                </DecisionPill>
              )}
              <DecisionPill mono>{confirmation.confirmation_id}</DecisionPill>
            </>
          }
        >
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {operationLabel}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {confirmation.details.task_name}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              {confirmation.details.action_summary && (
                <DecisionKeyValueRow
                  label={t("action")}
                  value={confirmation.details.action_summary}
                  mono={false}
                />
              )}
              {confirmation.details.trigger_summary && (
                <DecisionKeyValueRow
                  label={t("trigger")}
                  value={confirmation.details.trigger_summary}
                  mono={false}
                />
              )}
              <DecisionKeyValueRow
                label={t("createdAt")}
                value={new Date(confirmation.created_at).toLocaleString()}
                mono={false}
              />
              <DecisionKeyValueRow
                label={t("expiresAt")}
                value={new Date(confirmation.expires_at).toLocaleString()}
                mono={false}
              />
            </DecisionKeyValueList>
          </DecisionSurfaceBox>

          {/* Script preview */}
          {confirmation.details.script_preview && (
            <div className="space-y-1.5">
              <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Terminal className="size-3.5" aria-hidden="true" />
                {t("scriptPreview")}
              </span>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-(--terminal-surface) p-3 font-mono text-xs text-(--terminal-foreground)">
                {confirmation.details.script_preview}
              </pre>
            </div>
          )}

          {/* Warnings */}
          {confirmation.warnings.length > 0 && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">{t("warnings")}</span>
              <ul className="space-y-1.5">
                {confirmation.warnings.map((warning, i) => (
                  <li key={i}>
                    <DecisionCallout
                      tone={isHighRisk ? "danger" : "warning"}
                      icon={<AlertTriangle />}
                    >
                      {warning}
                    </DecisionCallout>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Admin requirement */}
          {confirmation.requires_admin && (
            <DecisionCallout tone="danger" icon={<ShieldAlert />}>
              {t("adminRequired")}
            </DecisionCallout>
          )}

          {/* Confirmation checkbox for critical operations */}
          {isCritical && (
            <div className="flex items-start gap-2.5 rounded-lg bg-muted/70 px-3 py-2.5">
              <Checkbox
                id="understand-risk"
                className="mt-0.5"
                checked={understood}
                onCheckedChange={(checked) =>
                  setUnderstoodForId(checked === true ? confirmation.confirmation_id : null)
                }
              />
              <Label htmlFor="understand-risk" className="cursor-pointer text-xs leading-snug">
                {t("understandRisks")}
              </Label>
            </div>
          )}
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <AlertDialogCancel disabled={loading}>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant={isHighRisk ? "destructive" : "default"}
            onClick={() => {
              confirmedRef.current = true
              onConfirm()
            }}
            disabled={loading || (isCritical && !understood)}
          >
            {loading ? t("processing") : t("confirm")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export interface AdminElevationDialogProps {
  open: boolean
  onRequestElevation: () => void
  onCancel: () => void
  loading?: boolean
}

export function AdminElevationDialog({
  open,
  onRequestElevation,
  onCancel,
  loading = false,
}: AdminElevationDialogProps) {
  const t = useTranslations("scheduler")
  const confirmedRef = useRef(false)

  return (
    <AlertDialog
      open={open}
      onOpenChange={(isOpen) => {
        if (isOpen) return
        if (confirmedRef.current) {
          confirmedRef.current = false
          return
        }
        onCancel()
      }}
    >
      <AlertDialogContent className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader tone="warning" icon={<ShieldAlert />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("adminElevationTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("adminElevationDesc")}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionSurfaceBox label={t("platformWindows")}>
            <p className="px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
              {t("adminElevationWindows")}
            </p>
          </DecisionSurfaceBox>
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <AlertDialogCancel disabled={loading}>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              confirmedRef.current = true
              onRequestElevation()
            }}
            disabled={loading}
            variant="default"
          >
            {loading ? t("requesting") : t("requestElevation")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
