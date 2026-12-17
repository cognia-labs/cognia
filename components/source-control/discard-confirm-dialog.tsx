"use client"

/**
 * Confirmation gate for discarding working-tree changes. Discarding is
 * irreversible (unlike unstage), so — matching VSCode's default — the panel
 * asks before throwing edits away. Shared by the per-file / group discard in
 * `changes-view` and the "Discard All" item in `sync-toolbar`; whether it opens
 * at all is decided by the caller from `prefs.confirmDiscard`.
 */

import { useTranslations } from "next-intl"
import { RotateCcwIcon } from "lucide-react"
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
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionPill,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"

interface DiscardConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  /** File name when discarding a single file; null/undefined for discard-all. */
  fileName?: string | null
  /** Bound repository/branch summary shown in the confirmation prompt. */
  targetSummary?: string | null
}

export function DiscardConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
  fileName,
  targetSummary,
}: DiscardConfirmDialogProps) {
  const t = useTranslations("sourceControl")
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="discard-confirm"
      >
        <DecisionDialogHeader
          tone="danger"
          icon={<RotateCcwIcon />}
          meta={
            targetSummary ? (
              <DecisionPill mono data-testid="discard-confirm-target">
                {targetSummary}
              </DecisionPill>
            ) : null
          }
        >
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("discard.confirmTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {fileName ? t("discard.confirmFile", { file: fileName }) : t("discard.confirmAll")}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogFooter>
          <AlertDialogCancel>{t("actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={onConfirm}
            data-testid="discard-confirm-action"
          >
            {t("discard.confirmAction")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
