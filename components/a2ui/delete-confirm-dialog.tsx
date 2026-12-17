"use client"

/**
 * Shared Delete Confirmation Dialog
 * Reusable across AppGallery, QuickAppBuilder, and other A2UI components
 * Uses AlertDialog for better accessibility with destructive confirmations
 */

import React, { memo, useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2, Trash2Icon } from "lucide-react"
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
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type { DeleteConfirmDialogProps } from "@/types/a2ui/renderer"

export const DeleteConfirmDialog = memo(function DeleteConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
  titleKey = "deleteConfirmTitle",
  descriptionKey = "deleteConfirmDescription",
}: DeleteConfirmDialogProps) {
  const t = useTranslations("a2ui")
  const [isConfirming, setIsConfirming] = useState(false)

  const handleConfirm = useCallback(
    async (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
      if (isConfirming) return
      setIsConfirming(true)
      try {
        await onConfirm()
        onOpenChange(false)
      } catch {
        // The owning editor reports the operation-specific error. Keeping the
        // controlled dialog open lets the user retry or cancel explicitly.
      } finally {
        setIsConfirming(false)
      }
    },
    [isConfirming, onConfirm, onOpenChange]
  )

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && isConfirming) return
        onOpenChange(next)
      }}
    >
      <AlertDialogContent className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}>
        <DecisionDialogHeader tone="danger" icon={<Trash2Icon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t(titleKey)}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t(descriptionKey)}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogFooter>
          <AlertDialogCancel
            className="w-full touch-manipulation sm:w-auto"
            disabled={isConfirming}
          >
            {t("cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            className="w-full touch-manipulation sm:w-auto"
            onClick={handleConfirm}
            disabled={isConfirming}
          >
            {isConfirming && <Loader2 className="size-4 animate-spin" />}
            {isConfirming ? t("deleting") : t("delete")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
})
