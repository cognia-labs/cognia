"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
import { toast } from "sonner"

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
import { deleteAuthoredWorkflows } from "@/lib/workflow/remote/host-writes"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

export interface WorkflowDeleteConfirmProps {
  workflow: WorkflowRow | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * Destructive-action confirm dialog for workflow deletion (Wave 4 / ADR-0026).
 *
 * The row leaves the list at once. On a paired phone the deletion is also
 * queued to the Host, which asks for remote control before it applies it.
 */
export function WorkflowDeleteConfirm({
  workflow,
  open,
  onOpenChange,
}: WorkflowDeleteConfirmProps) {
  const t = useTranslations("mobile.workflowList.deleteConfirm")
  const [busy, setBusy] = useState(false)

  async function handleConfirm() {
    if (!workflow || busy) return
    setBusy(true)
    try {
      await deleteAuthoredWorkflows([workflow], (name) => t("queueLabel", { name }))
      toast.success(t("toast", { name: workflow.name }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
      onOpenChange(false)
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return
        onOpenChange(next)
      }}
    >
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="workflow-delete-confirm"
      >
        <DecisionDialogHeader tone="danger" icon={<Trash2Icon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {workflow ? t("title", { name: workflow.name }) : ""}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("body")}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogFooter>
          <AlertDialogCancel disabled={busy} data-testid="workflow-delete-cancel">
            {t("cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault()
              void handleConfirm()
            }}
            data-testid="workflow-delete-confirm-button"
          >
            {t("confirm")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
