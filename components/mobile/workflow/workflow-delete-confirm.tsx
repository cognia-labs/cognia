"use client"

import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { WorkflowDeleteAlert } from "@/components/workflow/library/workflow-delete-alert"
import {
  deleteAuthoredWorkflows,
  retryWorkflowDeletions,
  type WorkflowDeletionOutcome,
} from "@/lib/workflow/remote/host-writes"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

export interface WorkflowDeleteConfirmProps {
  workflow: WorkflowRow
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
  const label = (name: string) => t("queueLabel", { name })
  const report = (outcomes: WorkflowDeletionOutcome[]) => {
    if (outcomes.every(({ status }) => status === "deleted")) {
      toast.success(t("toast", { name: workflow.name }))
    }
    return outcomes
  }

  return (
    <WorkflowDeleteAlert
      open={open}
      workflowIds={[workflow.id]}
      title={t("title", { name: workflow.name })}
      description={t("body")}
      onOpenChange={onOpenChange}
      onDelete={async (seen) =>
        report(await deleteAuthoredWorkflows([workflow], { seen, label }))
      }
      onRetry={async (unfinished, seen) =>
        report(await retryWorkflowDeletions(unfinished, { seen, label }))
      }
    />
  )
}
