"use client"

// Single + bulk workflow delete confirmation, driven by the store's
// `deleteDialogTarget`. Built-in workflows are protected: they're filtered out
// of the delete set and reported as skipped.

import { toast } from "sonner"
import { useTranslations } from "next-intl"

import { getWorkflow } from "@/lib/db/workflows"
import {
  deleteAuthoredWorkflows,
  retryWorkflowDeletions,
  type WorkflowDeletionOutcome,
} from "@/lib/workflow/remote/host-writes"
import { useWorkflowLibraryStore } from "@/stores/workflow"

import { WorkflowDeleteAlert } from "./workflow-delete-alert"

const NO_IDS: string[] = []

export function WorkflowDeleteDialog() {
  const t = useTranslations("workflows.library.bulk")
  const target = useWorkflowLibraryStore((s) => s.deleteDialogTarget)
  const close = useWorkflowLibraryStore((s) => s.closeDeleteDialog)
  const clearSelection = useWorkflowLibraryStore((s) => s.clearSelection)
  const ids = target?.ids ?? NO_IDS

  const report = (outcomes: WorkflowDeletionOutcome[]) => {
    const count = outcomes.filter(({ status }) => status === "deleted").length
    if (count > 0) toast.success(t("deleted", { count }))
    // What is left is listed in the dialog, no longer in the selection.
    clearSelection()
    return outcomes
  }

  return (
    <WorkflowDeleteAlert
      open={target !== null}
      workflowIds={ids}
      title={t("deleteConfirm.title", { count: ids.length })}
      description={t("deleteConfirm.description")}
      onOpenChange={(open) => {
        if (!open) close()
      }}
      onDelete={async (seen) => {
        const rows = await Promise.all(ids.map((id) => getWorkflow(id)))
        const deletable = rows.flatMap((row) => (row && !row.isBuiltIn ? [row] : []))
        const skipped = rows.filter((row) => row?.isBuiltIn).length
        const outcomes = await deleteAuthoredWorkflows(deletable, { seen })
        if (skipped > 0) toast.message(t("builtinSkipped", { count: skipped }))
        return report(outcomes)
      }}
      onRetry={async (unfinished, seen) =>
        report(await retryWorkflowDeletions(unfinished, { seen }))
      }
    />
  )
}
