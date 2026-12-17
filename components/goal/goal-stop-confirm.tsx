"use client"

/**
 * Confirmation before stopping a goal (ADR-0019).
 *
 * Stop is terminal: a stopped goal cannot be resumed, only re-run as a new
 * goal. History's delete already asked first while the far more common stop
 * did not, on the console card, the composer pill and the phone row alike.
 * Every stop now goes through this one dialog.
 */

import { useTranslations } from "next-intl"
import { OctagonXIcon } from "lucide-react"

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
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"

export interface GoalStopConfirmProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The objective being stopped, quoted so the user knows which goal. */
  objective: string
  onConfirm: () => void
}

export function GoalStopConfirm({
  open,
  onOpenChange,
  objective,
  onConfirm,
}: GoalStopConfirmProps) {
  const t = useTranslations("goal.stopConfirm")
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="goal-stop-confirm"
      >
        <DecisionDialogHeader tone="danger" icon={<OctagonXIcon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("body")}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogBody>
          <p className="line-clamp-3 rounded-lg bg-muted/70 px-3 py-2.5 text-sm leading-relaxed">
            {objective}
          </p>
        </DecisionDialogBody>
        <DecisionDialogFooter>
          <AlertDialogCancel data-testid="goal-stop-cancel">{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={onConfirm}
            data-testid="goal-stop-confirm-action"
          >
            {t("confirm")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

GoalStopConfirm.displayName = "GoalStopConfirm"
