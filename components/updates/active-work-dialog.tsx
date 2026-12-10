"use client"

import { useFormatter, useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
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
    <AlertDialog open={summary !== null} onOpenChange={(open) => !open && onWait()}>
      <AlertDialogContent data-testid="desktop-update-active-work-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("description", { details: format.list(parts, { type: "conjunction" }) })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="desktop-update-wait">{t("wait")}</AlertDialogCancel>
          <AlertDialogAction onClick={onProceed} data-testid="desktop-update-proceed">
            {t("proceed")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
