"use client"

// Single + bulk workflow delete confirmation, driven by the store's
// `deleteDialogTarget`. Built-in workflows are protected: they're filtered out
// of the delete set and reported as skipped.

import { useState } from "react"
import { toast } from "sonner"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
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
import { getWorkflow } from "@/lib/db/workflows"
import { deleteAuthoredWorkflows } from "@/lib/workflow/remote/host-writes"
import { useWorkflowLibraryStore } from "@/stores/workflow"

export function WorkflowDeleteDialog() {
  const t = useTranslations("workflows.library.bulk")
  const target = useWorkflowLibraryStore((s) => s.deleteDialogTarget)
  const close = useWorkflowLibraryStore((s) => s.closeDeleteDialog)
  const clearSelection = useWorkflowLibraryStore((s) => s.clearSelection)
  const [busy, setBusy] = useState(false)
  const ids = target?.ids ?? []

  const handleDelete = async () => {
    if (busy) return
    setBusy(true)
    try {
      const rows = await Promise.all(ids.map((id) => getWorkflow(id)))
      const deletable = rows.filter((r): r is NonNullable<typeof r> => !!r && !r.isBuiltIn)
      const skipped = rows.filter((r) => r?.isBuiltIn).length
      await deleteAuthoredWorkflows(deletable)
      if (deletable.length > 0) toast.success(t("deleted", { count: deletable.length }))
      if (skipped > 0) toast.message(t("builtinSkipped", { count: skipped }))
      close()
      clearSelection()
    } catch {
      toast.error(t("deleteFailed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !busy) close()
      }}
    >
      <AlertDialogContent className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}>
        <DecisionDialogHeader tone="danger" icon={<Trash2Icon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("deleteConfirm.title", { count: ids.length })}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("deleteConfirm.description")}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("deleteConfirm.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(e) => {
              e.preventDefault()
              void handleDelete()
            }}
            data-testid="workflow-delete-confirm"
          >
            {t("deleteConfirm.confirm")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
