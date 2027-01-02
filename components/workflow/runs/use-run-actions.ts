"use client"

import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { cancelRunWhereItRuns, deleteRunHistory } from "@/lib/workflow/remote/host-runs"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"

/**
 * Cancelling runs and deleting run history from any screen, with what came of
 * it said as it is: done, asked for, without effect, or not confirmed.
 */
export function useRunActions(): {
  cancelRun: (runId: string, reason: string) => Promise<void>
  /** Delete these finished runs, or every one of the workflow. False when it did not happen. */
  deleteRuns: (workflowId: string, runIds?: readonly string[]) => Promise<boolean>
} {
  const t = useTranslations("workflows.runs.actions")
  const tList = useTranslations("workflows.runs.list")

  /** True when the Host waits for a person; the toast has the code they answer with. */
  const askedForApproval = (error: unknown): boolean => {
    if (!(error instanceof HostConsentRequiredError)) return false
    toast.warning(
      error.consentCode ? t("needsApproval", { code: error.consentCode }) : t("needsApprovalNoCode")
    )
    return true
  }

  const cancelRun = useStableCallback(async (runId: string, reason: string) => {
    try {
      const outcome = await cancelRunWhereItRuns(runId, reason)
      if (outcome === "cancelled") toast.success(t("cancelled"))
      else toast.message(t(outcome === "requested" ? "cancelRequested" : "cancelEnded"))
    } catch (error) {
      if (askedForApproval(error)) return
      toast.error(
        workflowWriteAuthority() === "host"
          ? t("cancelUnconfirmed")
          : t("cancelFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    }
  })

  const deleteRuns = useStableCallback(async (workflowId: string, runIds?: readonly string[]) => {
    try {
      const { deletedCount, skippedActiveCount } = await deleteRunHistory(workflowId, runIds)
      if (deletedCount === 0 && skippedActiveCount > 0) {
        toast.error(tList("activeRunDeleteBlocked"))
        return false
      }
      toast.success(
        skippedActiveCount > 0
          ? tList("activeRunsKept", { count: skippedActiveCount })
          : tList("deleteSuccess")
      )
      return true
    } catch (error) {
      if (!askedForApproval(error)) {
        toast.error(
          workflowWriteAuthority() === "host" ? t("deleteUnconfirmed") : tList("deleteFailed")
        )
      }
      return false
    }
  })

  return { cancelRun, deleteRuns }
}
