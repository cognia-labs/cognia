"use client"

import { useRef } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { ClockAlertIcon } from "lucide-react"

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
  DecisionPill,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type { DesktopActiveWorkSummary } from "@/lib/updates/desktop-readiness"

export interface DesktopActiveWorkDialogProps {
  summary: DesktopActiveWorkSummary | null
  onWait: () => void
  onProceed: () => void
}

export function DesktopActiveWorkDialog({
  summary,
  onWait,
  onProceed,
}: DesktopActiveWorkDialogProps) {
  const t = useTranslations("updates.activeWorkDialog")
  const format = useFormatter()
  const proceededRef = useRef(false)
  const parts: string[] = []
  if (summary?.activeChats) parts.push(t("activeChats", { count: summary.activeChats }))
  if (summary?.runningTerminals) {
    parts.push(t("runningTerminals", { count: summary.runningTerminals }))
  }
  if (summary?.runningWorkflows) {
    parts.push(t("runningWorkflows", { count: summary.runningWorkflows }))
  }
  const unsavedDrafts = (summary?.unsavedSkillFiles ?? 0) + (summary?.pendingDraftWrites ?? 0)
  if (unsavedDrafts > 0) {
    parts.push(t("unsavedDrafts", { count: unsavedDrafts }))
  }

  return (
    <AlertDialog
      open={summary !== null}
      onOpenChange={(open) => {
        if (open) return
        if (proceededRef.current) {
          proceededRef.current = false
          return
        }
        onWait()
      }}
    >
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="desktop-update-active-work-dialog"
      >
        <DecisionDialogHeader tone="warning" icon={<ClockAlertIcon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("description", { details: format.list(parts, { type: "conjunction" }) })}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        {parts.length > 0 && (
          <DecisionDialogBody>
            <div className="flex flex-wrap gap-1.5 rounded-lg bg-muted/70 p-3">
              {parts.map((part) => (
                <DecisionPill key={part} tone="warning">
                  {part}
                </DecisionPill>
              ))}
            </div>
          </DecisionDialogBody>
        )}

        <DecisionDialogFooter>
          <AlertDialogCancel data-testid="desktop-update-wait">{t("wait")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              proceededRef.current = true
              onProceed()
            }}
            data-testid="desktop-update-proceed"
          >
            {t("proceed")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
