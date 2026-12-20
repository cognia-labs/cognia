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
import { enqueue } from "@/lib/db/mobile-outbound-queue"
import { deleteWorkflow } from "@/lib/db/workflows"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

export interface WorkflowDeleteConfirmProps {
  workflow: WorkflowRow | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * Destructive-action confirm dialog for workflow deletion (Wave 4 / ADR-0026).
 *
 * Local Dexie delete fires immediately so the row disappears from the list;
 * the desktop is informed via the outbound queue so the canonical store is
 * kept in sync once connectivity returns.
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
      // Local Dexie delete fires immediately so the row leaves the list.
      await deleteWorkflow(workflow.id)
      // Mirror the deletion to the desktop's canonical store via the outbound
      // queue. Without this the next `sync_pull` cursor re-emits the row,
      // because the desktop never learned of the delete. `workflow_delete`
      // routes through the companion RPC bridge → desktop `deleteWorkflow`,
      // which records a tombstone that `sync_pull` then replays as a
      // `deleted_ids` entry. The command is control-gated; if this device
      // lacks remote-control capability the job deadletters through the
      // existing outbound-queue retry UX rather than silently losing the edit.
      await enqueue({
        command: "workflow_delete",
        payload: { id: workflow.id },
        label: t("queueLabel", { name: workflow.name }),
      })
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
